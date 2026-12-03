/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  NativeSubscriptionActionOptions,
  NativeSubscriptionActionResult,
} from '../handlers/native-subscription-auth.js';

// 【補足】このファイルの役割:
// - WebViewProvider.ts（チャット画面 1 つ分を司る拡張ホスト側の中心クラス）のユニットテスト。
// - 検証範囲は広く、主に次のグループに分かれる（describe 単位）:
// 1. resolveQwenCliEntryPath: 起動する qwen CLI のエントリーパス解決。
// 2. attachToView: サイドバーへの接続、Webview ⇔ 拡張ホスト間メッセージ（画像パス解決・クリップボード・ログ・スラッシュコマンド通知など）。
// 3. 設定同期・新規セッション・パネルタイトル・初期モデル継承・完了通知（オレンジのドット）。
// 4. 認証失敗時の設定ロールバック、Web Shell 用デーモン起動（bootstrap）、権限確認（permission）ブリッジ。
// - VS Code API・エージェント（QwenAgentManager）・デーモン（QwenDaemonProcess）などの外部依存はすべて vi.mock で差し替え、
// WebViewProvider 自身のロジック（どのメッセージをいつ Webview に送るか、状態をどう更新するか）だけを検証する。
// - 本体のコメントの「Webview」は VS Code 内に表示される HTML 画面（ブラウザ相当）、「拡張ホスト（extension host）」は拡張の Node.js プロセスを指す。

// 【補足】サブスクリプション認証（Qwen アカウントでのログイン/ログアウト/アップグレード）まわりのモック。
// vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// ファクトリから参照するモックは vi.hoisted() の中で作る必要がある（通常の const だと未初期化エラーになる）。
// - pickModel: VS Code のクイックピック（showQuickPick）でのモデル選択を模す。
// - run: runNativeSubscriptionAction（ログイン処理本体）を模す。
// - callback: MessageHandler に登録されたサブスクリプション操作ハンドラーを捕まえておき、テストから直接呼ぶためのもの。
const subscriptionMocks = vi.hoisted(() => ({
  pickModel: vi.fn<() => Promise<string | undefined>>(),
  cancelModelPicker: vi.fn(),
  run: vi.fn<
    (
      options: NativeSubscriptionActionOptions,
    ) => Promise<NativeSubscriptionActionResult>
  >(),
  callback: undefined as
    | ((action?: 'logout' | 'upgrade') => Promise<void>)
    | undefined,
}));
vi.mock('../handlers/native-subscription-auth.js', () => ({
  runNativeSubscriptionAction: subscriptionMocks.run,
}));

// 【補足】テスト全体で共有するモック群をまとめて vi.hoisted() で生成し、分割代入で取り出している。
// 「〜CallbackRef」は { current } を持つ入れ物で、WebViewProvider がエージェントに登録したコールバックを捕まえる。
// テストは ref.current(...) を呼ぶことで「エージェントからイベントが届いた」状況を再現できる。
// （例: endTurnCallbackRef.current() でターン終了、streamChunkCallbackRef.current('x') でストリーム受信）
const {
  mockConfigChangeHandlers,
  availableCommandsCallbackRef,
  mockCreateImagePathResolver,
  mockConfigGet,
  mockConfigUpdate,
  mockGetGlobalTempDir,
  mockGetPanel,
  mockOnDidChangeConfiguration,
  mockOnDidChangeActiveTextEditor,
  mockOnDidChangeTextEditorSelection,
  mockOpenExternal,
  mockReadQwenSettingsForVSCode,
  mockWriteCodingPlanConfig,
  mockWriteModelProvidersConfig,
  mockClearPersistedAuth,
  mockApplyProviderInstallPlanToFile,
  mockSnapshotSettingsForRollback,
  mockRestoreSettingsSnapshot,
  slashCommandNotificationCallbackRef,
  endTurnCallbackRef,
  streamChunkCallbackRef,
  transcriptUpdateCallbackRef,
  mockShowInformationMessage,
  mockWindowState,
  mockQwenAgentManagerInstances,
  mockClipboardWriteText,
  mockEnvRemoteName,
  mockAsExternalUri,
  mockProbePreAuthHostGateRejection,
} = vi.hoisted(() => ({
  mockConfigChangeHandlers: [] as Array<
    (event: { affectsConfiguration: (section: string) => boolean }) => unknown
  >,
  availableCommandsCallbackRef: {
    current: undefined as
      | ((commands: Array<{ name: string; description?: string }>) => void)
      | undefined,
  },
  mockCreateImagePathResolver: vi.fn(),
  mockConfigGet: vi.fn(),
  mockConfigUpdate: vi.fn(),
  mockGetGlobalTempDir: vi.fn(() => '/global-temp'),
  mockGetPanel: vi.fn<() => { webview: { postMessage: unknown } } | null>(
    () => null,
  ),
  mockOnDidChangeConfiguration: vi.fn(
    (
      handler: (event: {
        affectsConfiguration: (section: string) => boolean;
      }) => unknown,
    ) => {
      mockConfigChangeHandlers.push(handler);
      return { dispose: vi.fn() };
    },
  ),
  mockOnDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
  mockOnDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
  mockOpenExternal: vi.fn(),
  mockReadQwenSettingsForVSCode: vi.fn<
    () => {
      provider: 'coding-plan' | 'api-key';
      apiKey: string;
      codingPlanRegion: 'china' | 'global';
    } | null
  >(() => null),
  mockWriteCodingPlanConfig: vi.fn(() => ({})),
  mockWriteModelProvidersConfig: vi.fn(),
  mockClearPersistedAuth: vi.fn(),
  mockApplyProviderInstallPlanToFile: vi.fn().mockResolvedValue(undefined),
  mockSnapshotSettingsForRollback: vi.fn<() => Record<string, unknown> | null>(
    () => null,
  ),
  mockRestoreSettingsSnapshot: vi.fn(),
  slashCommandNotificationCallbackRef: {
    current: undefined as
      | ((event: {
          sessionId: string;
          command: string;
          messageType: 'info' | 'error';
          message: string;
        }) => void)
      | undefined,
  },
  endTurnCallbackRef: {
    current: undefined as
      | ((reason?: string, source?: string) => void)
      | undefined,
  },
  streamChunkCallbackRef: {
    current: undefined as ((chunk: string) => void) | undefined,
  },
  transcriptUpdateCallbackRef: {
    current: undefined as
      | ((notification: Record<string, unknown>) => void)
      | undefined,
  },
  mockShowInformationMessage: vi.fn<
    (message: string, ...items: string[]) => Thenable<string | undefined>
  >(() => Promise.resolve(undefined)),
  mockWindowState: { focused: true },
  mockQwenAgentManagerInstances: [] as Array<{
    disconnect: ReturnType<typeof vi.fn>;
  }>,
  mockClipboardWriteText: vi.fn(),
  // `vscode.env.remoteName` is undefined in a local window and a string
  // ('ssh-remote', 'dev-container', 'wsl', ...) in a remote one.
  // `vscode.env.remoteName` はローカルウィンドウでは undefined、リモートウィンドウでは
  // 文字列（'ssh-remote'、'dev-container'、'wsl' など）になる。
  // 【補足】テストごとに current を書き換えてローカル/リモートを切り替える（vscode モックの getter が参照する）。
  mockEnvRemoteName: { current: undefined as string | undefined },
  mockAsExternalUri: vi.fn(),
  mockProbePreAuthHostGateRejection: vi.fn<
    (daemonBaseUrl: string, externalAuthority: string) => Promise<boolean>
  >(() => Promise.resolve(false)),
}));

// 【補足】core パッケージは本物を使い（importActual）、Storage だけ差し替える。
// グローバル一時ディレクトリを '/global-temp' に固定し、Webview の localResourceRoots の検証を安定させるため。
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    Storage: {
      getGlobalTempDir: mockGetGlobalTempDir,
    },
  };
});

const daemonMocks = vi.hoisted(() => {
  // Contract-faithful stand-in for QwenDaemonProcess: workspace switches
  // notify superseded listeners, exits notify exit listeners, and a disposed
  // subscription stops receiving either.
  // QwenDaemonProcess の契約（振る舞いの約束）に忠実な代役。ワークスペースが切り替わると
  // superseded（置き換え）リスナーへ通知し、終了時は exit リスナーへ通知する。
  // dispose 済みの購読はどちらも受け取らなくなる。
  // 【補足】start() は呼ばれるたびに runtimeCount を増やし、ポート 4101, 4102, ... とトークン token-1, token-2, ... を返す。
  // これでテストは「何回目の起動か」「どの URL が Webview に渡ったか」を判別できる。
  // 別のフォルダで start() されると、既存の購読者に「デーモンが置き換えられた」ことを知らせる（本物と同じ挙動）。
  class FakeQwenDaemonProcess {
    boundCwd: string | null = null;
    runtimeCount = 0;
    exitListeners = new Set<() => void>();
    supersededListeners = new Set<() => void>();

    async start(_cliEntryPath: string, workspaceCwd: string) {
      if (this.boundCwd !== null && this.boundCwd !== workspaceCwd) {
        for (const listener of [...this.supersededListeners]) listener();
      }
      this.boundCwd = workspaceCwd;
      this.runtimeCount += 1;
      return {
        baseUrl: `http://127.0.0.1:${4100 + this.runtimeCount}`,
        token: `token-${this.runtimeCount}`,
      };
    }

    addExitListener(listener: () => void) {
      this.exitListeners.add(listener);
      return {
        dispose: () => {
          this.exitListeners.delete(listener);
        },
      };
    }

    addSupersededListener(listener: () => void) {
      this.supersededListeners.add(listener);
      return {
        dispose: () => {
          this.supersededListeners.delete(listener);
        },
      };
    }

    dispose(): void {}
  }

  return {
    FakeQwenDaemonProcess,
    instances: [] as FakeQwenDaemonProcess[],
  };
});

// 【補足】本物の QwenDaemonProcess（qwen CLI をデーモンとして子プロセス起動するクラス）を上の Fake に差し替える。
// 生成されたインスタンスは daemonMocks.instances に記録され、テストから参照できる。
vi.mock('../../services/qwenDaemonProcess.js', () => ({
  QwenDaemonProcess: class extends daemonMocks.FakeQwenDaemonProcess {
    constructor() {
      super();
      daemonMocks.instances.push(this);
    }
  },
}));

// The probe's classification is pinned by preAuthHostGateProbe.test.ts
// against a real node:http server; here it is mocked at the module boundary
// so the bootstrap wiring can be driven both ways.
// 判定ロジック自体は preAuthHostGateProbe.test.ts で本物の node:http サーバーを相手に固定済み。
// ここではモジュール境界でモックし、起動処理（bootstrap）の配線を true/false の両方向から動かせるようにする。
vi.mock('./preAuthHostGateProbe.js', () => ({
  probePreAuthHostGateRejection: mockProbePreAuthHostGateRejection,
}));

// 【補足】'vscode' モジュールは VS Code の中でしか存在しないため、テストで使う API だけを持つ偽物に差し替える。
// - env.remoteName は getter にして、mockEnvRemoteName.current の値をテスト中に動的に変えられるようにしている。
// - workspace.workspaceFolders は '/workspace-root' の 1 フォルダ固定。
// - window.state.focused は「VS Code ウィンドウにフォーカスがあるか」で、完了通知のテストで切り替える。
vi.mock('vscode', () => ({
  CancellationTokenSource: class {
    token = {};
    cancel = subscriptionMocks.cancelModelPicker;
    dispose = vi.fn();
  },
  ExtensionMode: {
    Production: 1,
    Development: 2,
    Test: 3,
  },
  ConfigurationTarget: {
    Global: 'global',
  },
  Uri: {
    joinPath: vi.fn((base: { fsPath?: string }, ...parts: string[]) => ({
      fsPath: `${base.fsPath ?? ''}/${parts.join('/')}`.replace(/\/+/g, '/'),
    })),
    file: vi.fn((filePath: string) => ({ fsPath: filePath })),
    parse: vi.fn((value: string) => ({ toString: () => value })),
  },
  env: {
    get remoteName() {
      return mockEnvRemoteName.current;
    },
    asExternalUri: mockAsExternalUri,
    openExternal: mockOpenExternal,
    clipboard: {
      writeText: mockClipboardWriteText,
    },
  },
  window: {
    showQuickPick: subscriptionMocks.pickModel,
    onDidChangeActiveTextEditor: mockOnDidChangeActiveTextEditor,
    onDidChangeTextEditorSelection: mockOnDidChangeTextEditorSelection,
    activeTextEditor: undefined,
    showInformationMessage: mockShowInformationMessage,
    state: mockWindowState,
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace-root' } }],
    onDidChangeConfiguration: mockOnDidChangeConfiguration,
    getConfiguration: vi.fn(() => ({
      get: mockConfigGet,
      update: mockConfigUpdate,
    })),
  },
  commands: {
    executeCommand: vi.fn(),
  },
}));

// 【補足】~/.qwen/settings.json への読み書きを行う settingsWriter をモック化する（実ファイルを書き換えないため）。
// resolveProviderSettings だけは純粋関数なので本物を使う。
// スナップショット取得/復元（snapshotSettingsForRollback / restoreSettingsSnapshot）は認証失敗時のロールバック検証で使う。
vi.mock('../../services/settingsWriter.js', async (importOriginal) => ({
  resolveProviderSettings: (
    await importOriginal<typeof import('../../services/settingsWriter.js')>()
  ).resolveProviderSettings,
  writeCodingPlanConfig: mockWriteCodingPlanConfig,
  writeModelProvidersConfig: mockWriteModelProvidersConfig,
  readQwenSettingsForVSCode: mockReadQwenSettingsForVSCode,
  clearPersistedAuth: mockClearPersistedAuth,
  applyProviderInstallPlanToFile: mockApplyProviderInstallPlanToFile,
  snapshotSettingsForRollback: mockSnapshotSettingsForRollback,
  restoreSettingsSnapshot: mockRestoreSettingsSnapshot,
}));

// 【補足】QwenAgentManager（qwen CLI と ACP で通信するクラス）の偽物。
// onXxx 系はイベント購読用の登録メソッドで、重要なものは登録されたコールバックを ref に保存する。
// 生成されたインスタンスは mockQwenAgentManagerInstances に記録され、disconnect() が呼ばれたかなどを検証できる。
vi.mock('../../services/qwenAgentManager.js', () => ({
  QwenAgentManager: class {
    isConnected = false;
    currentSessionId = null;
    connect = vi.fn();
    createNewSession = vi.fn();
    setModelFromUi = vi.fn();
    onMessage = vi.fn();
    onStreamChunk = vi.fn((cb: (chunk: string) => void) => {
      streamChunkCallbackRef.current = cb;
    });
    onThoughtChunk = vi.fn();
    onModeInfo = vi.fn();
    onModeChanged = vi.fn();
    onUsageUpdate = vi.fn();
    onModelInfo = vi.fn();
    onModelChanged = vi.fn();
    onAvailableCommands = vi.fn(
      (
        callback: (
          commands: Array<{ name: string; description?: string }>,
        ) => void,
      ) => {
        availableCommandsCallbackRef.current = callback;
      },
    );
    onAvailableSkills = vi.fn();
    onAvailableModels = vi.fn();
    onSlashCommandNotification = vi.fn(
      (
        callback: (event: {
          sessionId: string;
          command: string;
          messageType: 'info' | 'error';
          message: string;
        }) => void,
      ) => {
        slashCommandNotificationCallbackRef.current = callback;
      },
    );
    onEndTurn = vi.fn((cb: (reason?: string, source?: string) => void) => {
      endTurnCallbackRef.current = cb;
    });
    onToolCall = vi.fn();
    onPlan = vi.fn();
    onTranscriptUpdate = vi.fn(
      (callback: (notification: Record<string, unknown>) => void) => {
        transcriptUpdateCallbackRef.current = callback;
      },
    );
    onDisconnected = vi.fn();
    disconnect = vi.fn();
    constructor() {
      mockQwenAgentManagerInstances.push(this);
    }
  },
}));

// 【補足】会話履歴の保存先（ConversationStore）の偽物。getAllConversations の戻り値をテストごとに変えられるよう hoisted で用意する。
const conversationStoreMocks = vi.hoisted(() => ({
  getAllConversations: vi.fn(
    async (): Promise<
      Array<{ id: string; title: string; messages: unknown[] }>
    > => [],
  ),
}));

vi.mock('../../services/conversationStore.js', () => ({
  ConversationStore: class {
    constructor(_context: unknown) {}
    createConversation = vi.fn().mockResolvedValue({
      id: 'conversation-1',
      messages: [],
    });
    addMessage = vi.fn().mockResolvedValue(undefined);
    getCurrentConversationId = vi.fn(() => null);
    getAllConversations = conversationStoreMocks.getAllConversations;
  },
}));

// 【補足】PanelManager（エディタータブ版 WebviewPanel の管理）の偽物。getPanel() は mockGetPanel の戻り値を返すので、
// テストで「パネルが開いている/いない」を切り替えられる。他のエクスポートは本物を使う。
vi.mock('./PanelManager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PanelManager.js')>();

  return {
    ...actual,
    PanelManager: class {
      constructor(_extensionUri: unknown, _onPanelDispose: () => void) {}
      getPanel() {
        return mockGetPanel();
      }
      setPanel = vi.fn();
      dispose = vi.fn();
    },
  };
});

// 【補足】Webview からのメッセージの大半を処理する MessageHandler の偽物。route() が呼ばれた内容だけを検証に使い、
// 実際のハンドラー処理は動かさない（WebViewProvider 自身が処理するメッセージだけを対象にするため）。
vi.mock('./MessageHandler.js', () => ({
  MessageHandler: class {
    setAuthInteractiveHandler = vi.fn();
    setSubscriptionAuthHandler = vi.fn(
      (callback: (action?: 'logout' | 'upgrade') => Promise<void>) => {
        subscriptionMocks.callback = callback;
      },
    );
    setCurrentConversationId = vi.fn();
    getCurrentConversationId = vi.fn(() => null);
    setupFileWatchers = vi.fn(() => ({ dispose: vi.fn() }));
    appendStreamContent = vi.fn();
    route = vi.fn();
  },
}));

vi.mock('./WebViewContent.js', () => ({
  WebViewContent: {
    generate: vi.fn(() => '<html />'),
  },
}));

vi.mock('../utils/imageHandler.js', () => ({
  createImagePathResolver: mockCreateImagePathResolver,
}));

// 【補足】exec / execFile を即座に成功扱いにするモック。完了通知などで外部コマンド（例: OS の通知）が実際に走らないようにする。
// 【推測】コールバック引数の位置が呼び出し方で変わる（args 省略時は第 2 引数がコールバック）ため、typeof で分岐している。
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    exec: vi.fn((_cmd: string, cb?: (err: Error | null) => void) => {
      cb?.(null);
    }),
    execFile: vi.fn(
      (_file: string, _args?: string[], cb?: (err: Error | null) => void) => {
        if (typeof _args === 'function') {
          (_args as unknown as (err: Error | null) => void)(null);
        } else {
          cb?.(null);
        }
      },
    ),
  };
});

vi.mock('../../utils/authErrors.js', () => ({
  isAuthenticationRequiredError: vi.fn(() => false),
}));

vi.mock('../../utils/errorMessage.js', () => ({
  getErrorMessage: vi.fn((error: unknown) => String(error)),
}));

// 【補足】ここから下はモック定義後の通常 import。vi.mock は巻き上げられるので、ここで import される WebViewProvider は
// すでにモック済みの依存を参照する。
import * as vscode from 'vscode';
import { WebViewProvider, resolveQwenCliEntryPath } from './WebViewProvider.js';
import {
  truncatePanelTitle,
  MAX_PANEL_TITLE_LENGTH,
} from '../utils/panelTitleUtils.js';
import { logger } from '../../utils/logger.js';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

// 【補足】VS Code の設定変更イベント（ConfigurationChangeEvent）を模すヘルパー。
// affectsConfiguration(section) は、引数で渡したセクション名のときだけ true を返す。
const createConfigChangeEvent = (...affectedSections: string[]) => ({
  affectsConfiguration: (section: string) => affectedSections.includes(section),
});

type WebViewMessageHandler = (message: {
  type: string;
  data?: unknown;
}) => Promise<void>;

// 【補足】起動する qwen CLI のエントリーパス解決のテスト。
// 第 2 引数は vscode.ExtensionMode（1: Production, 2: Development）。
// 開発モードではリポジトリの scripts/dev.js（TypeScript ソースから直接起動）を使い、
// それ以外は拡張に同梱された dist/qwen-cli/cli.js を使うことを確かめる。
describe('resolveQwenCliEntryPath', () => {
  // 【補足】一時ディレクトリに「packages/vscode-ide-companion」と「scripts/dev.js」を持つ疑似リポジトリを作る。
  // 拡張ルートから 2 階層上の scripts/dev.js が見つかれば、それが返ることを確認する。finally で必ず後片付けする。
  it('uses the source dev entry when the extension runs in development mode', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'qwen-vscode-dev-'));
    try {
      const extensionRoot = path.join(
        tempRoot,
        'packages',
        'vscode-ide-companion',
      );
      const devEntry = path.join(tempRoot, 'scripts', 'dev.js');
      mkdirSync(extensionRoot, { recursive: true });
      mkdirSync(path.dirname(devEntry), { recursive: true });
      writeFileSync(devEntry, '');

      expect(
        resolveQwenCliEntryPath({ fsPath: extensionRoot } as never, 2),
      ).toBe(devEntry);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // 【補足】extensionMode が未指定（本番相当）なら、ファイルの存在確認なしに同梱 CLI のパスを返す。
  it('uses the bundled CLI outside development mode', () => {
    expect(
      resolveQwenCliEntryPath(
        { fsPath: '/extension-root' } as never,
        undefined,
      ),
    ).toBe('/extension-root/dist/qwen-cli/cli.js');
  });
});

/**
 * Create a mock webview + provider and attach them.
 * If `captureMessageHandler` is true, the `onDidReceiveMessage` handler is
 * captured and returned so the test can simulate messages from the webview.
 *
 * 日本語
 * 模擬 Webview と WebViewProvider を作って接続（attach）する。
 * `captureMessageHandler` が true なら、`onDidReceiveMessage` に登録されたハンドラーを捕まえて返すので、
 * テストから「Webview からメッセージが届いた」状況を再現できる。
 * 【補足】戻り値の postMessage は「拡張ホスト → Webview」の送信を記録するモック。
 * viewDisposeListeners には onDidDispose のリスナーが溜まり、呼べば「ビューが閉じられた」状況を再現できる。
 */
async function setupAttachedProvider(options?: {
  captureMessageHandler?: boolean;
  context?: unknown;
}) {
  let messageHandler: WebViewMessageHandler | undefined;
  const viewDisposeListeners: Array<() => void> = [];

  const postMessage = vi.fn();
  const webview = {
    options: undefined as unknown,
    html: '',
    postMessage,
    asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
      toString: () => `webview:${uri.fsPath}`,
    })),
    onDidReceiveMessage: vi.fn((handler: WebViewMessageHandler) => {
      if (options?.captureMessageHandler) {
        messageHandler = handler;
      } else {
        void handler;
      }
      return { dispose: vi.fn() };
    }),
  };

  const provider = new WebViewProvider(
    (options?.context ?? { subscriptions: [] }) as never,
    { fsPath: '/extension-root' } as never,
  );

  await provider.attachToView(
    {
      webview,
      visible: true,
      onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDispose: vi.fn((listener: () => void) => {
        viewDisposeListeners.push(listener);
        return { dispose: vi.fn() };
      }),
    } as never,
    'qwen-code.chatView.sidebar',
  );

  return {
    webview,
    postMessage,
    provider,
    messageHandler,
    viewDisposeListeners,
  };
}

// 【補足】ファイル全体（すべての describe）に効くトップレベルの beforeEach。
// hoisted で共有しているモックや ref はテスト間で状態が残るため、毎回初期値に戻す。
// （例: ウィンドウはフォーカスあり、ローカルウィンドウ、Host ゲートは拒否しない、など）
beforeEach(() => {
  mockConfigChangeHandlers.length = 0;
  endTurnCallbackRef.current = undefined;
  streamChunkCallbackRef.current = undefined;
  transcriptUpdateCallbackRef.current = undefined;
  mockWindowState.focused = true;
  mockShowInformationMessage.mockReset();
  mockShowInformationMessage.mockReturnValue(Promise.resolve(undefined));
  mockClipboardWriteText.mockReset();
  mockClipboardWriteText.mockResolvedValue(undefined);
  mockEnvRemoteName.current = undefined;
  mockAsExternalUri.mockReset();
  mockProbePreAuthHostGateRejection.mockReset();
  mockProbePreAuthHostGateRejection.mockResolvedValue(false);
});

// 【補足】サイドバー（WebviewView）に接続したときの振る舞いを検証するグループ。
// attachToView は ChatWebviewViewProvider.resolveWebviewView() から呼ばれ、Webview のオプション設定・
// HTML 設定・メッセージ受信ハンドラー登録を行う。ここでは主に「Webview から来たメッセージにどう応答するか」
// 「エージェントからのイベントを Webview にどう転送するか」を見る。
describe('WebViewProvider.attachToView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQwenAgentManagerInstances.length = 0;
    mockGetPanel.mockReturnValue(null);
    mockConfigGet.mockImplementation(
      (_key: string, defaultValue: unknown) => defaultValue,
    );
    availableCommandsCallbackRef.current = undefined;
    slashCommandNotificationCallbackRef.current = undefined;
    // 【補足】画像パス解決関数のモック: 受け取ったパスに 'webview:' を付けた URI を返すだけの単純な変換。
    mockCreateImagePathResolver.mockReturnValue((paths: string[]) =>
      paths.map((entry) => ({
        path: entry,
        src: `webview:${entry}`,
      })),
    );
    // 【補足】エージェント接続（qwen CLI の起動・ACP 接続）は重く外部依存なので、何もしない関数に置き換える。
    // private メソッドなので prototype を unknown 経由でキャストして spyOn している（TypeScript の private は型チェック上だけの制約）。
    vi.spyOn(
      WebViewProvider.prototype as unknown as {
        initializeAgentConnection: () => Promise<void>;
      },
      'initializeAgentConnection',
    ).mockResolvedValue(undefined);
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。%s に引数が入る。
  // 本番/開発どちらの拡張モードでも、対話認証を開始すると subscriptionEnabled: true で認証画面が開くことを確かめる。
  // （開発モードだけ、あるいは本番だけでサブスクリプション認証が隠れてしまう退行を防ぐ）
  it.each([vscode.ExtensionMode.Production, vscode.ExtensionMode.Development])(
    'offers subscription authentication in extension mode %s',
    async (extensionMode) => {
      const { provider } = await setupAttachedProvider({
        context: { subscriptions: [], extensionMode },
      });
      await provider.startInteractiveAuth();
      const { route } = (
        provider as unknown as {
          messageHandler: { route: ReturnType<typeof vi.fn> };
        }
      ).messageHandler;
      expect(route).toHaveBeenCalledWith({
        type: 'auth',
        data: { subscriptionEnabled: true },
      });
    },
  );

  // 【補足】サイドバー接続時の 2 点を検証する:
  // 1. localResourceRoots（Webview が読み込んでよいローカルフォルダー）に、拡張の dist/assets、グローバル一時ディレクトリ、
  // ワークスペースルートが含まれること。含まれないと貼り付け画像やワークスペース内画像が Webview に表示されない。
  // 2. Webview からの 'resolveImagePaths' 要求に対し、接続中の Webview の asWebviewUri で変換した結果を
  // requestId 付きで 'imagePathsResolved' として返すこと（requestId で要求と応答を対応付ける）。
  it('configures sidebar views with workspace/temp roots and resolves image paths through the attached webview', async () => {
    let messageHandler:
      | ((message: { type: string; data?: unknown }) => Promise<void>)
      | undefined;

    const postMessage = vi.fn();
    const webview = {
      options: undefined as unknown,
      html: '',
      postMessage,
      asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
        toString: () => `webview:${uri.fsPath}`,
      })),
      onDidReceiveMessage: vi.fn(
        (
          handler: (message: { type: string; data?: unknown }) => Promise<void>,
        ) => {
          messageHandler = handler;
          return { dispose: vi.fn() };
        },
      ),
    };

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    await provider.attachToView(
      {
        webview,
        visible: true,
        onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
      } as never,
      'qwen-code.chatView.sidebar',
    );

    const roots = (
      webview.options as { localResourceRoots?: Array<{ fsPath: string }> }
    ).localResourceRoots;
    expect(roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fsPath: '/extension-root/dist' }),
        expect.objectContaining({ fsPath: '/extension-root/assets' }),
        expect.objectContaining({ fsPath: '/global-temp' }),
        expect.objectContaining({ fsPath: '/workspace-root' }),
      ]),
    );

    expect(messageHandler).toBeTypeOf('function');

    await messageHandler?.({
      type: 'resolveImagePaths',
      data: { paths: ['clipboard/example.png'], requestId: 7 },
    });

    expect(mockCreateImagePathResolver).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceRoots: ['/workspace-root'],
        toWebviewUri: expect.any(Function),
      }),
    );
    expect(postMessage).toHaveBeenCalledWith({
      type: 'imagePathsResolved',
      data: {
        resolved: [
          {
            path: 'clipboard/example.png',
            src: 'webview:clipboard/example.png',
          },
        ],
        requestId: 7,
      },
    });
  });

  // 【補足】Webview の 'copyToClipboard' 要求で VS Code のクリップボード API に書き込み、成功結果を requestId 付きで返すこと。
  // （Webview 内のブラウザ API ではクリップボードに書けない場合があるため、拡張ホストに代行させている）
  it('reports clipboard copy success back to the requesting webview', async () => {
    const { messageHandler, postMessage } = await setupAttachedProvider({
      captureMessageHandler: true,
    });

    await messageHandler?.({
      type: 'copyToClipboard',
      data: { text: 'copy me', requestId: 'copy-1' },
    });

    expect(mockClipboardWriteText).toHaveBeenCalledWith('copy me');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'copyToClipboardResult',
      data: { requestId: 'copy-1', success: true },
    });
  });

  // 【補足】Webview からの 'log' メッセージを拡張ホストのロガーに '[Webview]' 付きで出力すること。
  // 10,000 文字（MAX_WEBVIEW_LOG_LENGTH）を超える部分は切り詰めて '...[truncated]' を付け、
  // 改行は '\n' にエスケープして 1 行にすること（出力パネルが巨大なログで埋まるのを防ぐ）。
  it('writes webview log messages through the extension host logger', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const { messageHandler } = await setupAttachedProvider({
      captureMessageHandler: true,
    });
    const message = `render failed\n${'x'.repeat(10_000)}`;

    await messageHandler?.({
      type: 'log',
      data: { level: 'error', message },
    });

    expect(error).toHaveBeenCalledWith(
      '[Webview]',
      `${message.slice(0, 10_000)}...[truncated]`.replace('\n', '\\n'),
    );
    error.mockRestore();
  });

  // 【補足】クリップボード書き込みが失敗（reject）した場合も例外で落ちず、success: false とエラーメッセージを返すこと。
  // mockRejectedValueOnce で 1 回だけ失敗させている。
  it('reports clipboard copy failures back to the requesting webview', async () => {
    mockClipboardWriteText.mockRejectedValueOnce(new Error('denied'));
    const { messageHandler, postMessage } = await setupAttachedProvider({
      captureMessageHandler: true,
    });

    await messageHandler?.({
      type: 'copyToClipboard',
      data: { text: 'copy me', requestId: 'copy-1' },
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'copyToClipboardResult',
      data: { requestId: 'copy-1', success: false, error: 'denied' },
    });
  });

  // 【補足】エージェントから届くスラッシュコマンドの通知（例: /summary の進捗メッセージ）を、
  // 末尾に改行を付けた 'streamChunk' として Webview に流すこと（チャット欄に追記表示される）。
  it('streams slash-command notifications into the attached webview', async () => {
    const { postMessage } = await setupAttachedProvider();

    slashCommandNotificationCallbackRef.current?.({
      sessionId: 'session-1',
      command: '/summary',
      messageType: 'info',
      message: 'Generating project summary...',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'streamChunk',
      data: {
        chunk: 'Generating project summary...\n',
      },
    });
  });

  // 【補足】利用可能なコマンド一覧は Webview の準備完了前に届くことがある。拡張ホスト側でキャッシュしておき、
  // Webview から 'webviewReady' が来たら再送すること。これがないとスラッシュコマンドの補完候補が空になる。
  it('re-sends cached available commands when the webview becomes ready', async () => {
    const { postMessage, messageHandler } = await setupAttachedProvider({
      captureMessageHandler: true,
    });

    availableCommandsCallbackRef.current?.([
      {
        name: 'insight',
        description: 'Generate personalized insights',
      },
    ]);
    postMessage.mockClear();

    await messageHandler?.({
      type: 'webviewReady',
      data: {},
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'availableCommands',
      data: {
        commands: [
          {
            name: 'insight',
            description: 'Generate personalized insights',
          },
        ],
      },
    });
  });

  // 【補足】/insight の通知でも、構造化マーカー（JSON）でない普通の文字列なら特別扱いせず、通常の streamChunk として流すこと。
  it('does not special-case plain insight slash notifications in the provider', async () => {
    const { postMessage } = await setupAttachedProvider();

    slashCommandNotificationCallbackRef.current?.({
      sessionId: 'session-1',
      command: '/insight',
      messageType: 'info',
      message: 'Starting insight generation...',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'streamChunk',
      data: {
        chunk: 'Starting insight generation...\n',
      },
    });
  });

  // 【補足】/insight の通知本文が {"insight_progress": {...}} 形式の JSON なら、チャット欄に文字列として流すのではなく
  // 'insightProgress' メッセージ（段階・進捗率・詳細）に変換して送ること（Webview 側で進捗バーを表示するため）。
  it('routes structured insight progress markers into the attached webview', async () => {
    const { postMessage } = await setupAttachedProvider();

    slashCommandNotificationCallbackRef.current?.({
      sessionId: 'session-1',
      command: '/insight',
      messageType: 'info',
      message:
        '{"insight_progress":{"stage":"Analyzing sessions","progress":42,"detail":"21/50"}}',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'insightProgress',
      data: {
        stage: 'Analyzing sessions',
        progress: 42,
        detail: '21/50',
      },
    });
  });

  // 【補足】コマンド名が先頭の '/' なしの 'insight' で届いても、同じく insight コマンドとして扱うこと
  // （エージェント側の表記ゆれに対する耐性。isInsightCommand は先頭の / の有無を問わない）。
  it('routes structured insight progress markers even when command text is normalized differently', async () => {
    const { postMessage } = await setupAttachedProvider();

    slashCommandNotificationCallbackRef.current?.({
      sessionId: 'session-1',
      command: 'insight',
      messageType: 'info',
      message:
        '{"insight_progress":{"stage":"Analyzing sessions","progress":42,"detail":"21/50"}}',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'insightProgress',
      data: {
        stage: 'Analyzing sessions',
        progress: 42,
        detail: '21/50',
      },
    });
  });

  // 【補足】{"insight_ready": {"path": ...}} マーカーが届いたら、'insightReportReady' でレポートのパスを Webview に知らせること
  // （Webview 側はこれで進捗表示を消し、レポートを開くボタンを出す）。
  // 送信が非同期処理の後になるため、Promise.resolve() を 2 回 await してマイクロタスクを進めてから検証している。
  it('clears structured insight progress when the ready marker arrives', async () => {
    const { webview } = await setupAttachedProvider();

    slashCommandNotificationCallbackRef.current?.({
      sessionId: 'session-1',
      command: '/insight',
      messageType: 'info',
      message: '{"insight_ready":{"path":"/tmp/insight-report.html"}}',
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(webview.postMessage).toHaveBeenCalledWith({
      type: 'insightReportReady',
      data: {
        path: '/tmp/insight-report.html',
      },
    });
  });

  // 【補足】Webview の 'openInsightReport' 要求で、レポート HTML のファイル URI を vscode.env.openExternal（既定のブラウザ）で開くこと。
  it('opens the insight report in the browser when requested from the webview', async () => {
    const { messageHandler } = await setupAttachedProvider({
      captureMessageHandler: true,
    });

    await messageHandler?.({
      type: 'openInsightReport',
      data: { path: '/tmp/insight-report.html' },
    });

    expect(mockOpenExternal).toHaveBeenCalledWith({
      fsPath: '/tmp/insight-report.html',
    });
  });

  // 【補足】エディタータブ版のパネルが同時に開いていても、画像パス解決の結果は「要求してきた」サイドバーの Webview に返すこと。
  // 誤ってパネル側に送ると、サイドバーの画像がいつまでも表示されない（panelPostMessage が呼ばれないことも確認）。
  it('routes resolved image paths back to the requesting attached webview even when a panel exists', async () => {
    let messageHandler:
      | ((message: { type: string; data?: unknown }) => Promise<void>)
      | undefined;

    const attachedPostMessage = vi.fn();
    const panelPostMessage = vi.fn();
    mockGetPanel.mockReturnValue({
      webview: {
        postMessage: panelPostMessage,
      },
    });

    const webview = {
      options: undefined as unknown,
      html: '',
      postMessage: attachedPostMessage,
      asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
        toString: () => `attached:${uri.fsPath}`,
      })),
      onDidReceiveMessage: vi.fn(
        (
          handler: (message: { type: string; data?: unknown }) => Promise<void>,
        ) => {
          messageHandler = handler;
          return { dispose: vi.fn() };
        },
      ),
    };

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    await provider.attachToView(
      {
        webview,
        visible: true,
        onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
      } as never,
      'qwen-code.chatView.sidebar',
    );

    await messageHandler?.({
      type: 'resolveImagePaths',
      data: { paths: ['/global-temp/clipboard/example.png'], requestId: 8 },
    });

    expect(attachedPostMessage).toHaveBeenCalledWith({
      type: 'imagePathsResolved',
      data: {
        resolved: [
          {
            path: '/global-temp/clipboard/example.png',
            src: 'webview:/global-temp/clipboard/example.png',
          },
        ],
        requestId: 8,
      },
    });
    expect(panelPostMessage).not.toHaveBeenCalled();
  });

  // 【補足】スキル一覧（onAvailableSkills で届く）もコマンド一覧と同様にキャッシュし、'webviewReady' 後に再送すること。
  // エージェントに登録されたコールバックを mock.calls から取り出し、直接呼んで「スキル一覧が届いた」状況を作っている。
  it('replays available skills to the webview after webviewReady', async () => {
    let messageHandler:
      | ((message: { type: string; data?: unknown }) => Promise<void>)
      | undefined;

    const postMessage = vi.fn();
    const webview = {
      options: undefined as unknown,
      html: '',
      postMessage,
      asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
        toString: () => `webview:${uri.fsPath}`,
      })),
      onDidReceiveMessage: vi.fn(
        (
          handler: (message: { type: string; data?: unknown }) => Promise<void>,
        ) => {
          messageHandler = handler;
          return { dispose: vi.fn() };
        },
      ),
    };

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    await provider.attachToView(
      {
        webview,
        visible: true,
        onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
      } as never,
      'qwen-code.chatView.sidebar',
    );

    const agentManager = (
      provider as unknown as {
        agentManager: {
          onAvailableSkills: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    const onAvailableSkills = agentManager.onAvailableSkills.mock
      .calls[0]?.[0] as ((skills: string[]) => void) | undefined;

    expect(onAvailableSkills).toBeTypeOf('function');

    const skills = ['code-review-expert'];
    onAvailableSkills?.(skills);

    postMessage.mockClear();

    await messageHandler?.({
      type: 'webviewReady',
      data: {},
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'availableSkills',
      data: { skills },
    });
  });

  // 【補足】上のスキルのテストと同じ手順で、onAvailableCommands に登録されたコールバック経由のコマンド一覧が
  // 'webviewReady' 後に 'availableCommands' として再送されることを確認する。
  it('replays available commands to the webview after webviewReady', async () => {
    let messageHandler:
      | ((message: { type: string; data?: unknown }) => Promise<void>)
      | undefined;

    const postMessage = vi.fn();
    const webview = {
      options: undefined as unknown,
      html: '',
      postMessage,
      asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
        toString: () => `webview:${uri.fsPath}`,
      })),
      onDidReceiveMessage: vi.fn(
        (
          handler: (message: { type: string; data?: unknown }) => Promise<void>,
        ) => {
          messageHandler = handler;
          return { dispose: vi.fn() };
        },
      ),
    };

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    await provider.attachToView(
      {
        webview,
        visible: true,
        onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
        onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
      } as never,
      'qwen-code.chatView.sidebar',
    );

    const agentManager = (
      provider as unknown as {
        agentManager: {
          onAvailableCommands: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    const onAvailableCommands = agentManager.onAvailableCommands.mock
      .calls[0]?.[0] as
      | ((commands: Array<{ name: string; description: string }>) => void)
      | undefined;

    expect(onAvailableCommands).toBeTypeOf('function');

    const commands = [
      { name: 'skills', description: 'List available skills' },
      { name: 'compress', description: 'Compress the context' },
    ];
    onAvailableCommands?.(commands);

    postMessage.mockClear();

    await messageHandler?.({
      type: 'webviewReady',
      data: {},
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'availableCommands',
      data: { commands },
    });
  });
});

// 【補足】エージェントの会話記録（transcript）の更新通知を Webview へ転送する配線を検証するグループ。
describe('WebViewProvider transcript forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQwenAgentManagerInstances.length = 0;
    mockGetPanel.mockReturnValue(null);
  });

  it('forwards agent transcriptUpdate notifications to the webview', async () => {
    const { postMessage } = await setupAttachedProvider();

    // The subscription is registered in the provider constructor; without it
    // the webview never receives timeline frames and renders an empty
    // transcript while every other message flow keeps working.
    // この購読はプロバイダーのコンストラクタで登録される。これがないと他のメッセージは正常に流れるのに、
    // Webview にはタイムラインのフレームが一切届かず、会話記録が空のまま表示されてしまう。
    // 【補足】気づきにくい壊れ方なので、コールバックが登録されていること自体をまず確かめ、
    // その後 'transcriptUpdate' として通知がそのまま Webview に転送されることを検証する。
    expect(transcriptUpdateCallbackRef.current).toBeDefined();

    const notification = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello transcript' },
      },
    };

    transcriptUpdateCallbackRef.current?.(notification);

    expect(postMessage).toHaveBeenCalledWith({
      type: 'transcriptUpdate',
      data: notification,
    });
  });
});

// 【補足】VS Code の設定（qwen-code.*）と ~/.qwen/settings.json（qwen CLI の設定ファイル）の同期を検証するグループ。
// - VS Code → qwen 設定: syncVSCodeSettingsToQwenConfig（Coding Plan の API キーがあるときだけ書き込む）。
// - qwen 設定 → VS Code: syncQwenConfigToVSCodeSettings（秘密情報である API キーは VS Code 側に書き戻さない）。
// - 認証関連の設定変更時の再同期・認証解除（de-auth）。
// コンストラクタが onDidChangeConfiguration に登録したハンドラーは mockConfigChangeHandlers に溜まるので、
// .at(-1)（最後に登録されたもの）を取り出して直接呼び、「設定が変わった」状況を再現する。
describe('WebViewProvider settings sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigChangeHandlers.length = 0;
    mockConfigGet.mockImplementation(
      (_key: string, defaultValue: unknown) => defaultValue,
    );
  });

  // 【補足】provider が 'api-key' のときは、VS Code 設定に apiKey があっても同期せず false を返すこと。
  // api-key プロバイダーの詳細（Base URL やモデル）は対話型認証フローが管理するため、
  // ここで中途半端に書き込むと設定ファイルを壊してしまう。書き込み関数が一切呼ばれないことも確認する。
  it('does not report success for api-key settings without interactive auth data', async () => {
    mockConfigGet.mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'apiKey') {
        return 'sk-test';
      }
      if (key === 'provider') {
        return 'api-key';
      }
      return defaultValue;
    });

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    const synced = await (
      provider as unknown as {
        syncVSCodeSettingsToQwenConfig: () => Promise<boolean>;
      }
    ).syncVSCodeSettingsToQwenConfig();

    expect(synced).toBe(false);
    expect(mockWriteCodingPlanConfig).not.toHaveBeenCalled();
    expect(mockWriteModelProvidersConfig).not.toHaveBeenCalled();
  });

  // 【補足】qwen の設定ファイル → VS Code 設定の同期では、provider と codingPlanRegion だけを更新し、
  // apiKey（秘密情報）は書き戻さないこと。VS Code の設定は settings.json に平文で保存され、
  // 設定同期（Settings Sync）で他の端末に広がる可能性もあるため、キーを流出させない設計。
  it('only syncs non-secret VS Code settings from ~/.qwen/settings.json', async () => {
    mockReadQwenSettingsForVSCode.mockReturnValue({
      provider: 'coding-plan',
      apiKey: 'sk-updated',
      codingPlanRegion: 'global',
    });
    mockConfigGet.mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'provider') {
        return 'api-key';
      }
      if (key === 'apiKey') {
        return 'sk-current';
      }
      if (key === 'codingPlanRegion') {
        return 'china';
      }
      return defaultValue;
    });

    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    await (
      provider as unknown as {
        syncQwenConfigToVSCodeSettings: () => Promise<void>;
      }
    ).syncQwenConfigToVSCodeSettings();

    expect(mockConfigUpdate).toHaveBeenCalledTimes(2);
    expect(mockConfigUpdate).toHaveBeenCalledWith(
      'provider',
      'coding-plan',
      expect.anything(),
    );
    expect(mockConfigUpdate).toHaveBeenCalledWith(
      'codingPlanRegion',
      'global',
      expect.anything(),
    );
    expect(mockConfigUpdate).not.toHaveBeenCalledWith(
      'apiKey',
      'sk-updated',
      expect.anything(),
    );
  });

  // 【補足】qwen-code 配下でも認証に無関係な設定（AUTH_RELATED_QWEN_SETTINGS に含まれないもの）の変更では、
  // 同期処理を走らせないこと（不要な再接続を防ぐ）。
  it('ignores non-auth qwen-code setting changes', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    const syncSpy = vi
      .spyOn(
        provider as unknown as {
          syncVSCodeSettingsToQwenConfig: () => Promise<boolean>;
        },
        'syncVSCodeSettingsToQwenConfig',
      )
      .mockResolvedValue(true);

    const configChangeHandler = mockConfigChangeHandlers.at(-1);
    expect(configChangeHandler).toBeDefined();

    await configChangeHandler?.(createConfigChangeEvent('qwen-code'));

    expect(syncSpy).not.toHaveBeenCalled();
  });

  // 【補足】qwen-code.apiKey のような認証関連の設定が変わったら、同期処理がちょうど 1 回呼ばれること。
  it('reacts to auth-related qwen-code setting changes', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    const syncSpy = vi
      .spyOn(
        provider as unknown as {
          syncVSCodeSettingsToQwenConfig: () => Promise<boolean>;
        },
        'syncVSCodeSettingsToQwenConfig',
      )
      .mockResolvedValue(false);

    const configChangeHandler = mockConfigChangeHandlers.at(-1);
    expect(configChangeHandler).toBeDefined();

    await configChangeHandler?.(
      createConfigChangeEvent('qwen-code', 'qwen-code.apiKey'),
    );

    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが設定画面で apiKey を空にした場合の処理を検証する:
  // 1. 保存済みの認証情報を消去する（clearPersistedAuth）。
  // 2. 接続中のエージェントを切断する（古いキーのまま動き続けないように）。
  // 3. agentInitialized を false に戻す（次の操作で改めて接続・認証させるため）。
  it('clears persisted credentials and disconnects when apiKey is emptied', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    // Simulate an already-initialized agent connection
    // すでにエージェント接続が初期化済みの状態を模す
    (provider as unknown as { agentInitialized: boolean }).agentInitialized =
      true;

    // syncVSCodeSettingsToQwenConfig returns false because apiKey is empty
    // apiKey が空なので syncVSCodeSettingsToQwenConfig は false を返す
    vi.spyOn(
      provider as unknown as {
        syncVSCodeSettingsToQwenConfig: () => Promise<boolean>;
      },
      'syncVSCodeSettingsToQwenConfig',
    ).mockResolvedValue(false);

    // apiKey is empty (user cleared it in Settings)
    // apiKey は空（ユーザーが設定画面で消した）
    mockConfigGet.mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'apiKey') {
        return '';
      }
      return defaultValue;
    });

    const configChangeHandler = mockConfigChangeHandlers.at(-1);
    expect(configChangeHandler).toBeDefined();

    await configChangeHandler?.(
      createConfigChangeEvent('qwen-code', 'qwen-code.apiKey'),
    );

    // Should clear persisted auth
    // 保存済みの認証情報が消去されるはず
    expect(mockClearPersistedAuth).toHaveBeenCalledTimes(1);

    // Should disconnect the agent
    // エージェントが切断されるはず
    const agentManager = mockQwenAgentManagerInstances.at(-1);
    expect(agentManager?.disconnect).toHaveBeenCalledTimes(1);

    // agentInitialized should be reset
    // agentInitialized がリセットされるはず
    expect(
      (provider as unknown as { agentInitialized: boolean }).agentInitialized,
    ).toBe(false);
  });

  // 【補足】api-key プロバイダーでは VS Code の apiKey 設定をそもそも使わない（常に空）。
  // そのため「apiKey が空 = ユーザーが消した」と単純に判断すると、codingPlanRegion など別の設定を変えただけで
  // 誤って認証解除されてしまう。変更されたのが apiKey 自体でなければ認証を維持することを確かめる。
  it('does not de-auth when non-apiKey auth settings change on an api-key provider', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );

    // Simulate an already-initialized agent with api-key provider
    // api-key プロバイダーで、すでに初期化済みのエージェントがある状態を模す
    (provider as unknown as { agentInitialized: boolean }).agentInitialized =
      true;

    // syncVSCodeSettingsToQwenConfig returns false — normal for api-key providers
    // syncVSCodeSettingsToQwenConfig は false を返す（api-key プロバイダーでは正常な結果）
    vi.spyOn(
      provider as unknown as {
        syncVSCodeSettingsToQwenConfig: () => Promise<boolean>;
      },
      'syncVSCodeSettingsToQwenConfig',
    ).mockResolvedValue(false);

    // apiKey is empty because api-key providers don't use this VS Code setting
    // api-key プロバイダーはこの VS Code 設定を使わないので apiKey は空
    mockConfigGet.mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'apiKey') {
        return '';
      }
      if (key === 'provider') {
        return 'api-key';
      }
      return defaultValue;
    });

    const configChangeHandler = mockConfigChangeHandlers.at(-1);
    expect(configChangeHandler).toBeDefined();

    // Changing codingPlanRegion should NOT trigger de-auth
    // codingPlanRegion の変更で認証解除（de-auth）が起きてはならない
    await configChangeHandler?.(
      createConfigChangeEvent('qwen-code', 'qwen-code.codingPlanRegion'),
    );

    expect(mockClearPersistedAuth).not.toHaveBeenCalled();

    const agentManager = mockQwenAgentManagerInstances.at(-1);
    expect(agentManager?.disconnect).not.toHaveBeenCalled();

    // agentInitialized should remain true
    // agentInitialized は true のままのはず
    expect(
      (provider as unknown as { agentInitialized: boolean }).agentInitialized,
    ).toBe(true);
  });
});

// 【補足】サイドバーの「新しいセッション」ボタンの処理を検証する。
// forceNew: true を付けて必ず新しい ACP セッションを作らせ（既存セッションの再利用を防ぐ）、
// 現在の会話 ID を null にリセットすることを確かめる。
describe('WebViewProvider.createNewSession', () => {
  it('forces a fresh ACP session for the sidebar new-session action', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    const agentManager = (
      provider as unknown as {
        agentManager: {
          createNewSession: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    const messageHandler = (
      provider as unknown as {
        messageHandler: {
          setCurrentConversationId: ReturnType<typeof vi.fn>;
        };
      }
    ).messageHandler;

    await provider.createNewSession();

    expect(agentManager.createNewSession).toHaveBeenCalledWith(
      '/workspace-root',
      { forceNew: true },
    );
    expect(messageHandler.setCurrentConversationId).toHaveBeenCalledWith(null);
  });
});

// 【補足】エディタータブのタイトル（会話タイトル）を MAX_PANEL_TITLE_LENGTH 文字までに切り詰める関数のテスト。
// 「文字数」は UTF-16 のコード単位（string.length）ではなくコードポイント単位で数える点が重要。
// [...str] でスプレッド展開するとコードポイント単位の配列になるので、検証にはそれを使っている。
// （Java の String.length() も UTF-16 単位なので、絵文字は 2 と数えられる点は同じ）
describe('truncatePanelTitle', () => {
  it('passes through a short title unchanged', () => {
    expect(truncatePanelTitle('Short title')).toBe('Short title');
  });

  it('passes through an empty string unchanged', () => {
    expect(truncatePanelTitle('')).toBe('');
  });

  it(`passes through a title of exactly ${MAX_PANEL_TITLE_LENGTH} code points unchanged`, () => {
    const title = 'a'.repeat(MAX_PANEL_TITLE_LENGTH);
    expect(truncatePanelTitle(title)).toBe(title);
  });

  // 【補足】境界値: 上限を 1 文字超えたら、上限文字数 + 省略記号「…」1 文字になる。
  it('truncates a title of MAX+1 characters to MAX content chars + ellipsis', () => {
    const title = 'a'.repeat(MAX_PANEL_TITLE_LENGTH + 1);
    const result = truncatePanelTitle(title);
    expect(result).toBe('a'.repeat(MAX_PANEL_TITLE_LENGTH) + '…');
    expect([...result].length).toBe(MAX_PANEL_TITLE_LENGTH + 1);
  });

  it('truncates a very long title to MAX content code points + ellipsis', () => {
    const title = 'a'.repeat(200);
    const result = truncatePanelTitle(title);
    expect(result).toBe('a'.repeat(MAX_PANEL_TITLE_LENGTH) + '…');
    expect([...result].length).toBe(MAX_PANEL_TITLE_LENGTH + 1);
  });

  it('does not split a surrogate pair (emoji) at the truncation boundary', () => {
    // 49 ASCII chars + emoji (1 code point, 2 UTF-16 code units) + trailing text
    // Total: 49 + 1 + 5 = 55 code points → needs truncation
    // ASCII 49 文字 + 絵文字（1 コードポイント、UTF-16 では 2 コード単位）+ 後続テキスト。
    // 合計 49 + 1 + 5 = 55 コードポイント → 切り詰めが必要。
    // 【補足】string.slice(0, 50) のように UTF-16 単位で切ると絵文字の片割れ（サロゲートペアの半分）が残り、文字化けする。
    const emoji = '😀';
    const title = 'a'.repeat(MAX_PANEL_TITLE_LENGTH - 1) + emoji + 'extra';
    const result = truncatePanelTitle(title);
    // First 50 code points: 49 'a's + emoji, then '…' — emoji is not split
    // 先頭 50 コードポイント（'a' 49 個 + 絵文字）の後に '…'。絵文字は分割されない。
    expect(result).toBe('a'.repeat(MAX_PANEL_TITLE_LENGTH - 1) + emoji + '…');
    expect([...result].length).toBe(MAX_PANEL_TITLE_LENGTH + 1);
  });
});

// 【補足】新しいエディタータブを開くとき、元のチャットで使っていたモデルを引き継ぐ（setInitialModelId）仕組みのテスト。
// セッション作成後に applyInitialModelSelection() が setModelFromUi() でモデルを適用する。
// ただし提供終了（discontinued）した Qwen OAuth 無料枠のモデルは引き継がない。
// loadCurrentSessionMessages は private なので unknown 経由のキャストで呼び出している。
describe('WebViewProvider initial model inheritance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetPanel.mockReturnValue(null);
  });

  // 【補足】通常のモデル（glm-5）なら、自動認証付きで新規セッションを作った後にそのモデルが適用されること。
  it('applies the requested initial model after creating a new session', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    provider.setInitialModelId('glm-5');

    const agentManager = (
      provider as unknown as {
        agentManager: {
          currentSessionId: string | null;
          createNewSession: ReturnType<typeof vi.fn>;
          setModelFromUi: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    agentManager.createNewSession.mockResolvedValue('session-1');
    agentManager.setModelFromUi.mockResolvedValue({
      modelId: 'glm-5',
      name: 'GLM-5',
    });

    await (
      provider as unknown as {
        loadCurrentSessionMessages: (options?: {
          autoAuthenticate?: boolean;
        }) => Promise<boolean>;
      }
    ).loadCurrentSessionMessages();

    expect(agentManager.createNewSession).toHaveBeenCalledWith(
      '/workspace-root',
      { autoAuthenticate: true },
    );
    expect(agentManager.setModelFromUi).toHaveBeenCalledWith('glm-5');
  });

  // 【補足】`qwen3-coder-plus(qwen-oauth)` は提供終了した無料枠のモデル。新しいセッションに再適用されないこと
  // （適用すると、使えないモデルでセッションが始まり、最初のリクエストで失敗する）。
  it('does not apply a discontinued initial model to the new session', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    provider.setInitialModelId('qwen3-coder-plus(qwen-oauth)');

    const agentManager = (
      provider as unknown as {
        agentManager: {
          createNewSession: ReturnType<typeof vi.fn>;
          setModelFromUi: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    agentManager.createNewSession.mockResolvedValue('session-1');
    agentManager.setModelFromUi.mockResolvedValue({
      modelId: 'qwen3-coder-plus(qwen-oauth)',
      name: 'Qwen3 Coder Plus',
    });

    await (
      provider as unknown as {
        loadCurrentSessionMessages: (options?: {
          autoAuthenticate?: boolean;
        }) => Promise<boolean>;
      }
    ).loadCurrentSessionMessages();

    expect(agentManager.setModelFromUi).not.toHaveBeenCalled();
  });

  // 【補足】`$runtime|qwen-oauth|...` で始まるランタイムスナップショット ID は、提供終了モデルを包んでいても適用されること。
  // isDiscontinuedModel（utils/discontinuedModel.ts）は、既存のキャッシュ済みトークン由来のスナップショットを
  // 意図的に除外している（認証済みセッションはサーバーに拒否されるまで使い続けられる）。その境界を固定するテスト。
  it('still applies a runtime snapshot id that wraps a discontinued model', async () => {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    provider.setInitialModelId(
      '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)',
    );

    const agentManager = (
      provider as unknown as {
        agentManager: {
          createNewSession: ReturnType<typeof vi.fn>;
          setModelFromUi: ReturnType<typeof vi.fn>;
        };
      }
    ).agentManager;
    agentManager.createNewSession.mockResolvedValue('session-1');
    agentManager.setModelFromUi.mockResolvedValue({
      modelId: '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)',
      name: 'Qwen3 Coder Plus',
    });

    await (
      provider as unknown as {
        loadCurrentSessionMessages: (options?: {
          autoAuthenticate?: boolean;
        }) => Promise<boolean>;
      }
    ).loadCurrentSessionMessages();

    expect(agentManager.setModelFromUi).toHaveBeenCalledWith(
      '$runtime|qwen-oauth|qwen3-coder-plus(qwen-oauth)',
    );
  });
});

// 【補足】エージェントのターン終了時に出す「入力待ち」の合図を検証するグループ。合図は 2 種類ある:
// - オレンジのドット: エディタータブのアイコンを icon-orange.png に差し替える（設定 qwen-code.dotIndicator）。
// ユーザーがそのタブを見ていなければ、処理時間に関係なく付く。
// - 通知: VS Code の情報メッセージ「Qwen Code: Waiting for your input.」（設定 qwen-code.notifications）。
// 処理が 20 秒（LONG_TASK_THRESHOLD_MS）以上かかり、かつユーザーがパネルを見ていないときだけ出す。
// 時間経過は vi.useFakeTimers() の偽タイマーで制御する（実際に 20 秒待たずに済む）。
// 各テストの流れ: streamChunk で開始時刻（agentStartTime）を記録 → advanceTimersByTime で時間を進める → endTurn でターン終了。
// mockPanel の active（タブがアクティブ）/ visible（表示中）と mockWindowState.focused（VS Code にフォーカス）で
// 「ユーザーが見ているか」を組み立てる。
describe('Notification & dot indicator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockConfigGet.mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === 'dotIndicator') {
        return true;
      }
      if (key === 'notifications') {
        return true;
      }
      return defaultValue;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows orange dot and notification when a long task completes while panel is not active', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    // Simulate stream chunk to set agentStartTime
    // ストリームのチャンク受信を模して agentStartTime（処理開始時刻）を記録させる
    streamChunkCallbackRef.current?.('chunk');

    // Advance time past 20s threshold
    // 20 秒のしきい値を超えるまで時間を進める
    vi.advanceTimersByTime(25_000);

    // Trigger endTurn
    // ターン終了（endTurn）を発生させる
    endTurnCallbackRef.current?.('end_turn');

    // Orange dot should be set
    // オレンジのドットが付くはず
    expect(mockPanel.iconPath).toEqual(
      expect.objectContaining({
        fsPath: expect.stringContaining('icon-orange.png'),
      }),
    );

    // Notification should be shown
    // 通知が表示されるはず
    expect(mockShowInformationMessage).toHaveBeenCalledWith(
      'Qwen Code: Waiting for your input.',
      'Show',
    );
  });

  it('does not show notification for short tasks (< 20s)', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(5_000); // only 5s （5 秒だけ）
    endTurnCallbackRef.current?.('end_turn');

    // Orange dot should still appear (no duration requirement for dot)
    // オレンジのドットは付く（ドットには処理時間の条件がない）
    expect(mockPanel.iconPath).toEqual(
      expect.objectContaining({
        fsPath: expect.stringContaining('icon-orange.png'),
      }),
    );

    // But NO notification for short task
    // ただし短いタスクでは通知は出さない
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  // 【補足】パネルがアクティブ・表示中で、VS Code にもフォーカスがある＝ユーザーが画面を見ているので、ドットも通知も不要。
  it('does not show notification when user is watching the panel', async () => {
    const mockPanel = {
      active: true,
      visible: true,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = true;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn');

    // No dot (panel is active)
    // ドットなし（パネルがアクティブ）
    expect(mockPanel.iconPath).toBeUndefined();
    // No notification (user is watching)
    // 通知なし（ユーザーが見ている）
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  // 【補足】ツール呼び出しを挟むタスクでは endTurn が複数回届くことがある。通知は 1 回だけにすること（通知の連発防止）。
  it('does not send duplicate idle notifications for multi-turn tasks', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);

    // First endTurn (intermediate)
    // 1 回目の endTurn（途中）
    endTurnCallbackRef.current?.('end_turn');
    expect(mockShowInformationMessage).toHaveBeenCalledTimes(1);

    // Second endTurn (final) — should NOT fire another notification
    // 2 回目の endTurn（最終）— 追加の通知を出してはならない
    endTurnCallbackRef.current?.('end_turn');
    expect(mockShowInformationMessage).toHaveBeenCalledTimes(1);
  });

  // 【補足】source が 'background_notification' のターン（バックグラウンド処理の完了報告などで、ユーザーの入力を待っているわけではない）では、
  // Webview への streamEnd は reason/source 付きで送るが、「入力待ち」通知は出さないこと。
  it('does not show idle notification for background notification turns', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn', 'background_notification');

    expect(mockPanel.webview.postMessage).toHaveBeenCalledWith({
      type: 'streamEnd',
      data: expect.objectContaining({
        reason: 'end_turn',
        source: 'background_notification',
      }),
    });
    expect(mockShowInformationMessage).not.toHaveBeenCalledWith(
      'Qwen Code: Waiting for your input.',
      'Show',
    );
  });

  // 【補足】設定 notifications を false にすると通知は止まるが、ドットは独立した設定なので引き続き付くこと。
  it('does not notify when notifications setting is disabled', async () => {
    mockConfigGet.mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === 'notifications') {
        return false;
      }
      if (key === 'dotIndicator') {
        return true;
      }
      return defaultValue;
    });

    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn');

    // Dot should still appear
    // ドットは付くはず
    expect(mockPanel.iconPath).toEqual(
      expect.objectContaining({
        fsPath: expect.stringContaining('icon-orange.png'),
      }),
    );
    // But no notification
    // ただし通知は出ない
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  // 【補足】前のタスク（30 秒経過）が終わらないうちにユーザーが新しいメッセージを送った場合、開始時刻をリセットすること。
  // リセットしないと、次の 2 秒で終わる短いタスクが「古い開始時刻から 32 秒」と計算され、
  // 本来出ないはずの通知（phantom notification）が出てしまう。
  it('cancellation resets agentStartTime so the next short task does not trigger phantom notification', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    const { messageHandler } = await setupAttachedProvider({
      captureMessageHandler: true,
    });

    // Start a task
    // タスクを開始する
    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(30_000);

    // User sends a new message (resets timer)
    // ユーザーが新しいメッセージを送る（タイマーがリセットされる）
    await messageHandler?.({ type: 'sendMessage', data: { text: 'hello' } });

    // Short task starts and completes quickly
    // 短いタスクが始まり、すぐに完了する
    streamChunkCallbackRef.current?.('chunk2');
    vi.advanceTimersByTime(2_000);
    endTurnCallbackRef.current?.('end_turn');

    // Should NOT send notification (only 2s)
    // 通知は出ないはず（2 秒しか経っていない）
    expect(mockShowInformationMessage).not.toHaveBeenCalled();
  });

  // 【補足】逆に dotIndicator を false にするとドットは付かないが、通知は出ること（2 つの設定が独立していることの確認）。
  it('does not show dot when dotIndicator setting is disabled', async () => {
    mockConfigGet.mockImplementation((key: string, defaultValue?: unknown) => {
      if (key === 'dotIndicator') {
        return false;
      }
      if (key === 'notifications') {
        return true;
      }
      return defaultValue;
    });

    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false;

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn');

    // Dot should NOT appear (setting disabled)
    // ドットは付かないはず（設定で無効）
    expect(mockPanel.iconPath).toBeUndefined();
    // But notification should still fire
    // ただし通知は出るはず
    expect(mockShowInformationMessage).toHaveBeenCalled();
  });

  it('notifies when VS Code is focused but panel is not visible', async () => {
    const mockPanel = {
      active: false,
      visible: false,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = true; // VS Code focused （VS Code にフォーカスあり）

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn');

    // User is in VS Code but not looking at the panel — should notify
    // ユーザーは VS Code にいるがパネルを見ていない — 通知すべき
    expect(mockShowInformationMessage).toHaveBeenCalledWith(
      'Qwen Code: Waiting for your input.',
      'Show',
    );
  });

  it('notifies when VS Code is not focused but panel is visible', async () => {
    const mockPanel = {
      active: false,
      visible: true,
      webview: { postMessage: vi.fn() },
      iconPath: undefined as unknown,
    };
    mockGetPanel.mockReturnValue(mockPanel as never);
    mockWindowState.focused = false; // VS Code not focused （VS Code にフォーカスなし）

    await setupAttachedProvider();

    streamChunkCallbackRef.current?.('chunk');
    vi.advanceTimersByTime(25_000);
    endTurnCallbackRef.current?.('end_turn');

    // User left VS Code — should notify even though panel is visible
    // ユーザーは VS Code から離れている — パネルが表示中でも通知すべき
    expect(mockShowInformationMessage).toHaveBeenCalledWith(
      'Qwen Code: Waiting for your input.',
      'Show',
    );
  });
});

// 【補足】対話型認証（API キーなどを Webview のフォームで入力して接続する処理）で、認証に失敗したときに
// ~/.qwen/settings.json を元に戻す（ロールバックする）仕組みを検証するグループ。
// handleAuthInteractive の大まかな流れ:
// 1. 書き込み前の設定をスナップショットとして保存（snapshotSettingsForRollback）。
// 2. 入力内容からインストール計画（install plan）を作り、設定ファイルに適用（applyProviderInstallPlanToFile）。
// 3. エージェントに再接続（doInitializeAgentConnection）し、authState で認証成否を判定。
// 4. 失敗（authState !== true や例外）なら、スナップショットを復元し、悪いキーで動くエージェントを切断し、authError を Webview に送る。
// これがないと、間違った API キーで設定ファイルが上書きされ、以前は動いていた設定まで壊れてしまう。
// doInitializeAgentConnection はテストごとに差し替えて、成功/失敗/例外の各ケースを作る。
describe('WebViewProvider.handleAuthInteractive credential rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSnapshotSettingsForRollback.mockReturnValue(null);
  });

  // Minimal real-ish provider config + inputs so the real buildInstallPlan
  // (core is not mocked beyond Storage) produces a valid plan.
  // 本物の buildInstallPlan（core は Storage 以外モックしていない）が有効な計画を作れるだけの、
  // 本物に近い最小限のプロバイダー設定と入力値。
  // 【補足】Parameters<T>[0] は「関数 T の第 1 引数の型」を取り出すユーティリティ型。テスト用の値をその型として扱うためのキャスト。
  const providerConfig = {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com',
    envKey: 'DEEPSEEK_API_KEY',
    models: [{ id: 'deepseek-v4-flash' }],
    modelNamePrefix: 'DeepSeek',
  } as unknown as Parameters<WebViewProvider['handleAuthInteractive']>[0];
  const inputs = {
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-bad-key',
    modelIds: ['deepseek-v4-flash'],
  } as unknown as Parameters<WebViewProvider['handleAuthInteractive']>[1];

  function makeProvider() {
    const provider = new WebViewProvider(
      { subscriptions: [] } as never,
      { fsPath: '/extension-root' } as never,
    );
    // Avoid touching the real webview pipe.
    // 本物の Webview への送信経路には触れないようにする。
    // 【補足】sendMessageToWebView をモックに差し替え、Webview に送られたメッセージ（authState や authError）を検証できるようにしている。
    (
      provider as unknown as { sendMessageToWebView: () => void }
    ).sendMessageToWebView = vi.fn();
    return provider;
  }

  // 【補足】MiniMax の画像生成モデル（image-01）のように「サービス用モデル」だけを初めて保存した場合の挙動:
  // 会話用モデルが選ばれていないので再接続（initialize）はせず、ロールバックもしない。
  // Webview には「未認証」を 1 回だけ伝え、「会話用モデルを設定してください」と案内を出すこと。
  // （保存直後に再接続して失敗扱いにすると、正しく保存したサービス設定まで巻き戻されてしまう）
  it('keeps a first-time service save without claiming authentication or rolling it back', async () => {
    const { minimaxProvider, resolveBaseUrl } = await import(
      '@qwen-code/qwen-code-core'
    );
    const provider = makeProvider();
    const initialize = vi.fn();
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
      }
    ).doInitializeAgentConnection = initialize;
    await provider['handleAuthInteractive'](minimaxProvider, {
      baseUrl: resolveBaseUrl(minimaxProvider),
      apiKey: 'test-image',
      modelIds: ['image-01'],
    });
    expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledOnce();
    expect(initialize).not.toHaveBeenCalled();
    expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
    expect(
      (
        provider as unknown as {
          sendMessageToWebView: ReturnType<typeof vi.fn>;
        }
      ).sendMessageToWebView,
    ).toHaveBeenCalledExactlyOnceWith({
      type: 'authState',
      data: { authenticated: false },
    });
    expect(mockShowInformationMessage).toHaveBeenCalledWith(
      'Service models saved. Configure a conversation model to start chatting.',
    );
  });

  // 【補足】再接続（同じモデルを再設定）するとき、既存のモデル定義にユーザーが手で付けた項目
  // （表示名、contextWindowSize、customHeaders など）を失わずにそのまま残すこと。
  // 計画（plan）の modelProviders に既存のモデル定義がそのまま入っていることを確認する。
  it('retains saved model fields when reconnecting through the extension', async () => {
    const model = {
      id: inputs.modelIds[0],
      baseUrl: inputs.baseUrl,
      envKey: 'DEEPSEEK_API_KEY',
      name: '[DeepSeek] My tuned model',
      generationConfig: {
        contextWindowSize: 65536,
        customHeaders: { 'X-Route': '${ROUTE}' },
      },
    };
    mockSnapshotSettingsForRollback.mockReturnValue({
      modelProviders: { openai: [model] },
    });
    const provider = makeProvider();
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      (provider as unknown as { authState: boolean }).authState = true;
    });
    await provider['handleAuthInteractive'](providerConfig, inputs);
    expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledOnce();
    expect(
      mockApplyProviderInstallPlanToFile.mock.calls[0][0].modelProviders[0]
        .models,
    ).toEqual([model]);
    expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
  });

  // 【補足】OpenAI 互換 API には 2 つの通信形式（wire）がある: Chat Completions API（authType 'openai'）と
  // Responses API（authType 'openai-responses'、モデル定義では wireApi: 'responses'）。
  // 再接続時にどちらを選ぶかを、条件の組み合わせごとに表形式で検証する（$name に各ケース名が入る）:
  // - sibling: 同じモデル ID で Chat 版と Responses 版の両方の定義があるか。
  // - savedAuth: 保存済みの選択中 authType。
  // - otherEndpoint: 別の Base URL で接続し直したか（その場合は既存のプリセットを引き継がず新規扱いで Chat 形式）。
  // - explicitChat: ユーザーが明示的に Chat Completions を選んだか。
  // 既存エンドポイントへの再接続なら、既存のモデル定義（経路）を変えずに保持することも確認する。
  it.each([
    {
      name: 'Responses-only reconnect',
      sibling: false,
      savedAuth: undefined,
      otherEndpoint: false,
      explicitChat: false,
      expected: 'openai-responses',
    },
    {
      name: 'selected Responses beside Chat',
      sibling: true,
      savedAuth: 'openai-responses',
      otherEndpoint: false,
      explicitChat: false,
      expected: 'openai-responses',
    },
    {
      name: 'selected Chat beside Responses',
      sibling: true,
      savedAuth: 'openai',
      otherEndpoint: false,
      explicitChat: false,
      expected: 'openai',
    },
    {
      name: 'new endpoint',
      sibling: false,
      savedAuth: 'openai-responses',
      otherEndpoint: true,
      explicitChat: false,
      expected: 'openai',
    },
    {
      name: 'explicit Chat choice',
      sibling: false,
      savedAuth: 'openai-responses',
      otherEndpoint: false,
      explicitChat: true,
      expected: 'openai',
    },
  ])(
    'preserves preset routes and selects the identified wire: $name',
    async ({ sibling, savedAuth, otherEndpoint, explicitChat, expected }) => {
      const model = {
        id: inputs.modelIds[0],
        baseUrl: inputs.baseUrl,
        envKey: 'DEEPSEEK_API_KEY',
        name: '[DeepSeek] Tuned',
        wireApi: 'responses',
        generationConfig: { contextWindowSize: 32000 },
      };
      mockSnapshotSettingsForRollback.mockReturnValue({
        modelProviders: {
          openai: [
            ...(sibling ? [{ ...model, wireApi: undefined }] : []),
            model,
          ],
        },
        model: { name: model.id },
        security: { auth: { selectedType: savedAuth } },
      });
      const provider = makeProvider();
      (
        provider as unknown as {
          doInitializeAgentConnection: () => Promise<void>;
        }
      ).doInitializeAgentConnection = vi.fn(async () => {
        (provider as unknown as { authState: boolean }).authState = true;
      });
      await provider['handleAuthInteractive'](providerConfig, {
        ...inputs,
        ...(otherEndpoint ? { baseUrl: 'https://another.example/v1' } : {}),
        ...(explicitChat ? { wireApi: 'chat-completions' as const } : {}),
      });
      expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledOnce();
      const plan = mockApplyProviderInstallPlanToFile.mock.calls[0][0];
      expect(plan.authType).toBe(expected);
      if (!otherEndpoint && !explicitChat) {
        expect(plan.modelProviders[0].models).toEqual([
          ...(sibling ? [{ ...model, wireApi: undefined }] : []),
          model,
        ]);
      } else {
        expect(plan.modelProviders[0].models).toHaveLength(1);
        expect(plan.modelProviders[0].models[0]).toMatchObject({
          id: model.id,
          baseUrl: otherEndpoint
            ? 'https://another.example/v1'
            : inputs.baseUrl,
          ...(explicitChat ? { wireApi: 'chat-completions' } : {}),
        });
        if (otherEndpoint) {
          expect(plan.modelProviders[0].models[0].wireApi).toBeUndefined();
        }
      }
    },
  );

  // 【補足】Chat 形式のモデルと Responses 形式のモデルが混在するプリセットで再接続しても、
  // 各モデルの API 形式・選択中のモデル（deepseek-v4-flash）・authType のどれも変わらないこと。
  it('reconnects a mixed preset without changing either API or the selected model', async () => {
    const models = [
      {
        id: 'deepseek-v4-pro',
        name: '[DeepSeek] Pro',
        baseUrl: inputs.baseUrl,
        envKey: 'DEEPSEEK_API_KEY',
      },
      {
        id: 'deepseek-v4-flash',
        name: '[DeepSeek] Flash',
        baseUrl: inputs.baseUrl,
        envKey: 'DEEPSEEK_API_KEY',
        wireApi: 'responses',
      },
    ];
    mockSnapshotSettingsForRollback.mockReturnValue({
      modelProviders: { openai: models },
      model: { name: 'deepseek-v4-flash', baseUrl: inputs.baseUrl },
      security: { auth: { selectedType: 'openai-responses' } },
    });
    const provider = makeProvider();
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      (provider as unknown as { authState: boolean }).authState = true;
    });
    await provider['handleAuthInteractive'](
      { ...providerConfig, models: models.map(({ id }) => ({ id })) },
      { ...inputs, modelIds: models.map(({ id }) => id) },
    );
    expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledOnce();
    const plan = mockApplyProviderInstallPlanToFile.mock.calls[0][0];
    expect(plan.modelProviders[0].models).toEqual(models);
    expect(plan.authType).toBe('openai-responses');
    expect(plan.modelSelection).toEqual({ modelId: 'deepseek-v4-flash' });
    expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
  });

  // 【補足】再接続自体は動いたがバックエンドがキーを拒否した（authState が true にならない）場合、
  // 書き込み前のスナップショットが復元されること。
  it('restores the snapshot when the reconnect leaves authState !== true', async () => {
    const snapshot = { env: { OPENAI_API_KEY: 'sk-old' } };
    mockSnapshotSettingsForRollback.mockReturnValue(snapshot);

    const provider = makeProvider();
    // doInitializeAgentConnection runs but the backend rejects the key, so
    // authState stays false.
    // doInitializeAgentConnection は実行されるが、バックエンドがキーを拒否するので authState は false のまま。
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
        authState: boolean;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      (provider as unknown as { authState: boolean }).authState = false;
    });

    await (
      provider as unknown as {
        handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
      }
    ).handleAuthInteractive(providerConfig, inputs);

    expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledTimes(1);
    expect(mockRestoreSettingsSnapshot).toHaveBeenCalledWith(snapshot);
  });

  // 【補足】ロールバック後、拒否されたキーで接続済みのエージェントを切断し、agentInitialized を false に戻すこと。
  it('disconnects the agent after rolling back rejected credentials', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      env: { OPENAI_API_KEY: 'sk-old' },
    });

    const provider = makeProvider();
    const disconnect = vi.fn();
    (
      provider as unknown as {
        agentManager: { disconnect: () => void };
        agentInitialized: boolean;
      }
    ).agentManager = { disconnect } as never;
    (provider as unknown as { agentInitialized: boolean }).agentInitialized =
      true;
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
        authState: boolean;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      // Reconnect happened (sets agentInitialized true) but auth rejected.
      // 再接続は行われた（agentInitialized が true になる）が、認証は拒否された。
      (provider as unknown as { agentInitialized: boolean }).agentInitialized =
        true;
      (provider as unknown as { authState: boolean }).authState = false;
    });

    await (
      provider as unknown as {
        handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
      }
    ).handleAuthInteractive(providerConfig, inputs);

    // Bad-key agent must be torn down so later actions don't hit it.
    // 悪いキーのエージェントは破棄しなければならない。そうしないと後続の操作がそれに当たってしまう。
    expect(disconnect).toHaveBeenCalled();
    expect(
      (provider as unknown as { agentInitialized: boolean }).agentInitialized,
    ).toBe(false);
  });

  // 【補足】認証に成功したら、新しい設定を残す（ロールバックしない）こと。
  it('does NOT restore when the reconnect authenticates (authState === true)', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      env: { OPENAI_API_KEY: 'sk-old' },
    });

    const provider = makeProvider();
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
        authState: boolean;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      (provider as unknown as { authState: boolean }).authState = true;
    });

    await (
      provider as unknown as {
        handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
      }
    ).handleAuthInteractive(providerConfig, inputs);

    expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
  });

  // 【補足】ロールバック（設定ファイルの書き戻し）自体が失敗しても例外を外に漏らさず、
  // ユーザー向けの authError は必ず Webview に送ること。送られないと、画面が「接続中」のまま止まってしまう。
  it('swallows a rollback write failure so the authError message still sends', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      env: { OPENAI_API_KEY: 'sk-old' },
    });
    // restore itself throws (e.g. EPERM on Windows renameSync).
    // 復元処理そのものが例外を投げる（例: Windows の renameSync で EPERM）。
    mockRestoreSettingsSnapshot.mockImplementation(() => {
      throw new Error('EPERM: rename failed');
    });

    const provider = makeProvider();
    const sendToWebView = (
      provider as unknown as { sendMessageToWebView: ReturnType<typeof vi.fn> }
    ).sendMessageToWebView;
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
        authState: boolean;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      (provider as unknown as { authState: boolean }).authState = false;
    });

    await expect(
      (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs),
    ).resolves.toBeUndefined();

    // The rollback throw must not prevent the user-facing authError.
    // ロールバックの例外が、ユーザー向けの authError の送信を妨げてはならない。
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'authError' }),
    );
  });

  it('rolls back + disconnects + reports authError when doInitializeAgentConnection throws (outer catch)', async () => {
    // The outer catch handles unexpected exceptions (disk errors, partial
    // writes) — the path where rollback is most likely to also be needed.
    // 外側の catch は想定外の例外（ディスクエラー、書き込み途中の失敗）を扱う。ここはロールバックが最も必要になりやすい経路でもある。
    const snapshot = { env: { OPENAI_API_KEY: 'sk-old' } };
    mockSnapshotSettingsForRollback.mockReturnValue(snapshot);

    const provider = makeProvider();
    const sendToWebView = (
      provider as unknown as { sendMessageToWebView: ReturnType<typeof vi.fn> }
    ).sendMessageToWebView;
    const disconnect = vi.fn();
    (
      provider as unknown as { agentManager: { disconnect: () => void } }
    ).agentManager = { disconnect } as never;
    (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
      }
    ).doInitializeAgentConnection = vi.fn(async () => {
      // Partial init: agent process spawned (agentInitialized=true) then a
      // post-connect step throws.
      // 部分的な初期化: エージェントのプロセスは起動した（agentInitialized=true）が、接続後の処理で例外が出た。
      (provider as unknown as { agentInitialized: boolean }).agentInitialized =
        true;
      throw new Error('disk exploded mid-reconnect');
    });

    await expect(
      (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs),
    ).resolves.toBeUndefined();

    // (1) snapshot restored, (2) the half-connected stale-credential agent is
    // torn down, (3) authError with "Configuration failed", (4) resolved
    // without throwing (asserted above).
    // 確認項目: (1) スナップショットが復元される、(2) 古い認証情報で半端に接続したエージェントが破棄される、
    // (3) "Configuration failed" を含む authError が送られる、(4) 例外を投げずに完了する（上で検証済み）。
    expect(mockRestoreSettingsSnapshot).toHaveBeenCalledWith(snapshot);
    expect(disconnect).toHaveBeenCalled();
    expect(
      (provider as unknown as { agentInitialized: boolean }).agentInitialized,
    ).toBe(false);
    expect(sendToWebView).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'authError',
        data: expect.objectContaining({
          message: expect.stringContaining('Configuration failed'),
        }),
      }),
    );
  });
});

// 【補足】Web Shell（デーモン経由でブラウザ側 UI が qwen と直接通信する方式）の起動処理（bootstrap）を検証するグループ。
// Webview から 'webShellReady' が届くと、拡張ホストは次の手順で接続情報を渡す:
// 1. ワークスペースフォルダーのパスを正規化（シンボリックリンクを実体パスに解決）する。
// 2. QwenDaemonProcess.start() でデーモンを起動（または再利用）し、baseUrl と token を得る。
// 3. リモートウィンドウなら asExternalUri でポート転送後の URL に変換し、Host ゲートの事前確認を行う。
// 4. workspaceState（ワークスペースごとの永続ストレージ）から前回のセッション ID を復元し、
// 'webShellBootstrap' メッセージで Webview に渡す。
// また、サブスクリプション認証（Qwen アカウント）がデーモン接続（subscriptionRuntime）経由で動く部分もここで検証する。
describe('WebViewProvider web-shell daemon bootstrap', () => {
  // 【補足】vscode モックの workspaceFolders を差し替えるヘルパー（モック上は書き込み可能なので unknown 経由でキャスト）。
  function setWorkspaceFolders(folders: string[]): void {
    (
      vscode.workspace as unknown as {
        workspaceFolders: Array<{ uri: { fsPath: string } }>;
      }
    ).workspaceFolders = folders.map((fsPath) => ({ uri: { fsPath } }));
  }

  // 【補足】workspaceState が常に空（undefined）を返す拡張コンテキスト。複数のホストで共有するデーモンのテストで使う。
  function createSharedContext(): unknown {
    return {
      subscriptions: [],
      workspaceState: {
        get: vi.fn(() => undefined),
        update: vi.fn(() => Promise.resolve()),
      },
    };
  }

  /**
   * A view-host context whose Memento only answers the keys it is seeded with,
   * and writes through — so a migration that retires an entry is observable.
   *
   * 日本語
   * 事前に与えたキーにだけ値を返し、書き込みはそのまま entries に反映する（write-through）Memento を持つ、ビューホスト用のコンテキスト。
   * これにより、古いエントリーを廃止（削除）する移行処理が行われたかをテストから観察できる。
   * 【補足】Memento は VS Code のキー・値ストア（workspaceState / globalState）のインターフェース。update(key, undefined) は削除を意味する。
   */
  function createSessionStateContext(entries: Record<string, unknown>) {
    return {
      subscriptions: [],
      workspaceState: {
        get: vi.fn((key: string) => entries[key]),
        update: vi.fn((key: string, value: unknown) => {
          if (value === undefined) {
            delete entries[key];
          } else {
            entries[key] = value;
          }
          return Promise.resolve();
        }),
      },
    };
  }

  // 【補足】workspaceState に Web Shell のセッション ID を保存するキーの接頭辞。後ろにワークスペースのパスが付く
  // （例: 'qwenCode.webShellSessionId:/workspace-a'）。フォルダーごとに前回の会話を復元するために使う。
  const WEB_SHELL_SESSION_KEY_PREFIX = 'qwenCode.webShellSessionId:';

  /** Run `body` against a folder reachable only through a symlink. （シンボリックリンク経由でしか到達できないフォルダーに対して `body` を実行する） */
  async function withSymlinkedWorkspace<T>(
    body: (paths: { alias: string; canonical: string }) => Promise<T>,
  ): Promise<T> {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-vscode-workspace-'));
    // 【補足】一時ディレクトリに実体フォルダー workspace と、それを指すリンク workspace-link を作り、
    // ワークスペースとしてはリンク側（alias）を開いた状態にする。canonical は realpath で解決した実体パス。
    // Windows では通常のシンボリックリンク作成に管理者権限が要るため、権限不要の junction を使う。
    const target = path.join(root, 'workspace');
    const alias = path.join(root, 'workspace-link');
    mkdirSync(target);
    symlinkSync(
      target,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      setWorkspaceFolders([alias]);
      return await body({ alias, canonical: realpathSync.native(target) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockQwenAgentManagerInstances.length = 0;
    mockGetPanel.mockReturnValue(null);
    conversationStoreMocks.getAllConversations.mockReset();
    conversationStoreMocks.getAllConversations.mockResolvedValue([]);
    mockConfigGet.mockImplementation(
      (_key: string, defaultValue: unknown) => defaultValue,
    );
    daemonMocks.instances.length = 0;
    setWorkspaceFolders(['/workspace-a']);
    vi.spyOn(
      WebViewProvider.prototype as unknown as {
        initializeAgentConnection: () => Promise<void>;
      },
      'initializeAgentConnection',
    ).mockResolvedValue(undefined);
  });

  // 【補足】サブスクリプション認証の処理を「どのホスト（どの Web Shell 接続）が所有しているか」を検証するサブグループ。
  // 認証中にセッションやワークスペースが変わったり、ビューが閉じられたりした場合に、
  // 古いフローの結果が新しい状態に誤って適用されない（遅れて届いた結果を無視する）ことが主眼。
  describe('native subscription host ownership', () => {
    beforeEach(() => {
      subscriptionMocks.run.mockReset();
      subscriptionMocks.pickModel.mockReset();
    });
    afterEach(() => vi.restoreAllMocks());

    // 【補足】サイドバーを接続し、'webShellReady' で Web Shell を起動するヘルパー。
    // sessionId を渡すと workspaceState にそのセッション ID が保存済みの状態から始まる（null なら新規＝下書き状態）。
    // 起動時に送られたメッセージは mockClear() で消し、以降の送信だけを検証できるようにする。
    async function setup(sessionId: string | null = 'session-a') {
      const attached = await setupAttachedProvider({
        captureMessageHandler: true,
        context: createSessionStateContext(
          sessionId
            ? { [WEB_SHELL_SESSION_KEY_PREFIX + '/workspace-a']: sessionId }
            : {},
        ),
      });
      await attached.messageHandler?.({ type: 'webShellReady' });
      attached.postMessage.mockClear();
      return attached;
    }

    // 【補足】デーモンクライアント（DaemonClient）のサブスクリプション関連 API を spyOn で差し替えるヘルパー。
    // - activateSubscription: 成功（モデル qwen3.8-max、ランタイム同期 applied）を返す。
    // - setSessionModel: セッションのモデル切り替え。
    // - workspaceProviders: ワークスペースの現在のプロバイダー情報（現在はサブスクリプション）。
    // 戻り値の各 spy で「どの API が呼ばれたか/呼ばれなかったか」を検証する。
    function stubActivation(
      options: Pick<NativeSubscriptionActionOptions, 'transport'>,
    ) {
      const client = options.transport as DaemonClient;
      const workspace = client.workspaceByCwd('/workspace-a');
      const workspaceByCwd = vi
        .spyOn(client, 'workspaceByCwd')
        .mockReturnValue(workspace);
      const activate = vi
        .spyOn(workspace, 'activateSubscription')
        .mockResolvedValue({
          authType: 'qwen-subscription',
          modelId: 'qwen3.8-max',
          runtimeSync: { status: 'applied' },
        });
      const setModel = vi
        .spyOn(client, 'setSessionModel')
        .mockResolvedValue({});
      const providers = vi
        .spyOn(workspace, 'workspaceProviders')
        .mockResolvedValue({
          v: 1,
          workspaceCwd: '/workspace-a',
          initialized: true,
          current: {
            authType: 'qwen-subscription',
            modelId: 'qwen3.8-max(qwen-subscription)',
          },
          providers: [],
        });
      return { workspaceByCwd, activate, setModel, providers };
    }

    // 【補足】サイドバーでサブスクリプション認証フローを開始するヘルパー。
    // MessageHandler に登録されたハンドラー（subscriptionMocks.callback）を呼ぶと、プロバイダーは
    // 'qwenSubscriptionAuth' メッセージで flowId（このフローの識別子）を Webview に送る。
    // その flowId と、フローの所有者（subscriptionRuntime）のクライアントに対する spy を返す。
    async function openSidebar(sessionId: string | null = 'session-a') {
      const attached = await setup(sessionId);
      await subscriptionMocks.callback!();
      const event = attached.postMessage.mock.calls
        .map(
          ([message]) => message as { type: string; data: { flowId: string } },
        )
        .find((message) => message.type === 'qwenSubscriptionAuth');
      expect(event?.data.flowId).toBeTypeOf('string');
      const owner = (
        attached.provider as unknown as {
          subscriptionRuntime: { client: DaemonClient };
        }
      ).subscriptionRuntime;
      const calls = stubActivation({ transport: owner.client });
      return { ...attached, flowId: event!.data.flowId, calls };
    }

    // 【補足】有効化（activate）の正常系を、セッションの有無 × プロジェクト側のモデル設定上書きの有無の 4 通りで検証する:
    // 1. 'qwenSubscriptionActivate' を受けると、フロー開始時に捕まえた所有者のクライアントで activateSubscription を呼ぶ
    // （settingsScope: 'user' ＝ユーザー設定に保存）。ネイティブのログイン処理（run）は使わない。
    // 2. セッションがあれば、そのセッションのモデルを 'qwen3.8-max(qwen-subscription)' に切り替える（既定値としては保存しない）。
    // セッションがなければ切り替えず、結果に draft: true を付けて Webview の下書き状態に反映させる。
    // 3. プロジェクト設定が別プロバイダー（openai）を選んでいても、workspaceProviders を問い合わせて判断を変えたりしない。
    // 4. この時点ではまだ authSuccess を送らず、Webview から 'qwenSubscriptionComplete' が届いて初めて authSuccess を送り authState を true にする。
    it.each([
      [null, false],
      ['session-a', false],
      [null, true],
      ['session-a', true],
    ] as const)(
      'activates through its captured owner (session: %s, project override: %s)',
      async (sessionId, projectOverride) => {
        const attached = await openSidebar(sessionId);
        if (projectOverride) {
          attached.calls.providers.mockResolvedValue({
            v: 1,
            workspaceCwd: '/workspace-a',
            initialized: true,
            current: {
              authType: 'openai',
              modelId: 'fixture-openai(openai)',
            },
            providers: [
              {
                kind: 'model_provider',
                status: 'ok',
                authType: 'openai',
                current: true,
                models: [
                  {
                    modelId: 'fixture-openai(openai)',
                    baseModelId: 'fixture-openai',
                    name: 'Fixture OpenAI',
                    isCurrent: true,
                    isRuntime: false,
                  },
                ],
              },
            ],
          });
        }
        expect(subscriptionMocks.run).not.toHaveBeenCalled();
        await attached.messageHandler?.({
          type: 'qwenSubscriptionActivate',
          data: {
            flowId: attached.flowId,
            requestId: 'request',
          },
        });
        expect(attached.calls.workspaceByCwd).toHaveBeenCalledWith(
          '/workspace-a',
        );
        expect(attached.calls.activate).toHaveBeenCalledWith({
          signal: expect.any(AbortSignal),
          settingsScope: 'user',
        });
        if (sessionId) {
          expect(attached.calls.setModel).toHaveBeenCalledExactlyOnceWith(
            sessionId,
            'qwen3.8-max(qwen-subscription)',
            undefined,
            { persistDefault: false },
          );
        } else {
          expect(attached.calls.setModel).not.toHaveBeenCalled();
        }
        expect(attached.calls.providers).not.toHaveBeenCalled();
        expect(attached.postMessage).toHaveBeenCalledWith({
          type: 'qwenSubscriptionActivationResult',
          data: {
            flowId: attached.flowId,
            requestId: 'request',
            modelId: 'qwen3.8-max',
            draft: !sessionId,
          },
        });
        expect(attached.postMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'authSuccess' }),
        );
        await attached.messageHandler?.({
          type: 'qwenSubscriptionComplete',
          data: { flowId: attached.flowId, message: 'Qwen connected' },
        });
        expect(attached.postMessage).toHaveBeenCalledWith({
          type: 'authSuccess',
          data: { message: 'Qwen connected' },
        });
        expect(
          (attached.provider as unknown as { authState: boolean }).authState,
        ).toBe(true);
      },
    );

    // 【補足】サイドバーでサインアウトしたら、拡張ホスト側の認証状態キャッシュ（authState）を false に戻し、
    // 'authSignedOut' を送ること（汎用の authState: false ではなく、サインアウト専用のメッセージで知らせる）。
    it('clears the host auth cache when the sidebar signs out', async () => {
      const attached = await openSidebar();
      (attached.provider as unknown as { authState: boolean }).authState = true;
      await attached.messageHandler?.({
        type: 'qwenSubscriptionSignedOut',
        data: { flowId: attached.flowId },
      });
      expect(
        (attached.provider as unknown as { authState: boolean }).authState,
      ).toBe(false);
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'authSignedOut',
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authState',
        data: { authenticated: false },
      });
    });

    // 【補足】ランタイム同期が failed のとき、モデルを切り替えず、成功も報告せず、エラー付きの結果を返すこと。
    // サブスクリプション画面を閉じない（qwenSubscriptionClosed を送らない）ので、ユーザーはエラーを見て再試行できる。
    it('keeps failed sidebar activation visible and never binds the model or reports success', async () => {
      const attached = await openSidebar();
      attached.calls.activate.mockResolvedValue({
        authType: 'qwen-subscription',
        modelId: 'qwen3.8-max',
        runtimeSync: { status: 'failed' },
      });
      await attached.messageHandler?.({
        type: 'qwenSubscriptionActivate',
        data: { flowId: attached.flowId, requestId: 'request' },
      });
      expect(attached.calls.setModel).not.toHaveBeenCalled();
      expect(attached.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'qwenSubscriptionActivationResult',
          data: expect.objectContaining({ error: true }),
        }),
      );
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authSuccess',
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'qwenSubscriptionClosed' }),
      );
    });

    // 【補足】ログイン失敗（'qwenSubscriptionError'）は authError としてオンボーディング画面に伝え、
    // 直後に authCancelled を送らないこと（送るとエラー表示がキャンセル扱いで消えてしまう）。
    it('sends a sidebar login failure to onboarding without a trailing cancellation', async () => {
      const attached = await openSidebar();
      await attached.messageHandler?.({
        type: 'qwenSubscriptionError',
        data: {
          flowId: attached.flowId,
          message: '无法申请授权链接，请重新登录。',
        },
      });
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'authError',
        data: { message: '无法申请授权链接，请重新登录。' },
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authCancelled',
      });
    });

    // 【補足】有効化の処理中（activateSubscription の応答待ち）に状況が変わったら、遅れて届いた成功結果を無視することを検証する。
    // 状況の変化: セッション切り替え / 別ワークスペースでのデーモン再起動 / ビュー破棄 / キャンセル /
    // コマンドパレットからの認証開始 / Webview からの認証開始 / ワークスペースフォルダーなし。
    // いずれの場合も、応答が後から届いてもモデルを切り替えず、authSuccess を送らず、フローを閉じる（qwenSubscriptionClosed）。
    // これがないと、すでに別のセッションに移ったのに古いフローがそのセッションのモデルを書き換える、といった事故が起きる。
    // 【補足】finish に応答の resolve を保存しておき、状況を変えた後で呼ぶことで「遅れて届く応答」を再現している。
    // vi.waitFor は条件が満たされるまで繰り返し確認するヘルパー（非同期で activate が呼ばれるのを待つ）。
    it.each([
      'session',
      'workspace',
      'dispose',
      'cancel',
      'command-auth',
      'webview-auth',
      'no-folder',
    ] as const)('ignores late sidebar activation after %s', async (change) => {
      const attached = await openSidebar();
      let finish!: () => void;
      attached.calls.activate.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                authType: 'qwen-subscription',
                modelId: 'qwen3.8-max',
                runtimeSync: { status: 'applied' },
              });
          }),
      );
      const pending = attached.messageHandler?.({
        type: 'qwenSubscriptionActivate',
        data: { flowId: attached.flowId, requestId: 'request' },
      });
      await vi.waitFor(() =>
        expect(attached.calls.activate).toHaveBeenCalledOnce(),
      );
      if (change === 'session')
        await attached.messageHandler?.({
          type: 'webShellSessionChanged',
          data: { workspaceCwd: '/workspace-a', sessionId: 'session-b' },
        });
      else if (change === 'workspace')
        await daemonMocks.instances[0].start('', '/workspace-b');
      else if (change === 'no-folder') {
        setWorkspaceFolders([]);
        await attached.messageHandler?.({ type: 'webShellReady' });
      } else if (change === 'dispose') attached.provider.dispose();
      else if (change === 'command-auth')
        await attached.provider.startInteractiveAuth();
      else if (change === 'webview-auth')
        await attached.messageHandler?.({
          type: 'auth',
          data: { subscriptionEnabled: true },
        });
      else
        await attached.messageHandler?.({
          type: 'qwenSubscriptionCancel',
          data: { flowId: attached.flowId },
        });
      finish();
      await pending;
      expect(attached.calls.setModel).not.toHaveBeenCalled();
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authSuccess',
      });
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'qwenSubscriptionClosed',
        data: { flowId: attached.flowId },
      });
    });

    // 【補足】flowId が現在のフローと一致しない（古い/別の）有効化要求は無視すること。
    it('ignores an activation message for another sidebar flow', async () => {
      const attached = await openSidebar();
      await attached.messageHandler?.({
        type: 'qwenSubscriptionActivate',
        data: { flowId: 'stale', requestId: 'request' },
      });
      expect(attached.calls.activate).not.toHaveBeenCalled();
    });

    // 【補足】サブスクリプションで使えるモデルがない（subscription_models_unavailable / subscription_model_unavailable）場合の扱い。
    // flatMap でセッション有無 × エラーコードの 4 通りを作っている。
    // モデル選択画面（pickModel）は出さず、モデルも切り替えずにフローを閉じ、ログイン自体は成功しているので
    // authState: true として入力欄（composer）に戻すこと。成功メッセージ（authSuccess）は送らない。
    it.each(
      [null, 'session-a'].flatMap((sessionId) =>
        [
          'subscription_models_unavailable',
          'subscription_model_unavailable',
        ].map((code) => ({ sessionId, code })),
      ),
    )(
      'returns $sessionId to the composer after $code without choosing a model',
      async ({ sessionId, code }) => {
        const attached = await openSidebar(sessionId);
        attached.calls.activate.mockRejectedValueOnce({
          body: { code },
        });
        await attached.messageHandler?.({
          type: 'qwenSubscriptionActivate',
          data: { flowId: attached.flowId, requestId: 'request' },
        });
        expect(subscriptionMocks.pickModel).not.toHaveBeenCalled();
        expect(attached.calls.activate).toHaveBeenCalledOnce();
        expect(attached.calls.setModel).not.toHaveBeenCalled();
        expect(attached.postMessage).toHaveBeenCalledWith({
          type: 'qwenSubscriptionClosed',
          data: { flowId: attached.flowId },
        });
        expect(attached.postMessage).toHaveBeenCalledWith({
          type: 'authState',
          data: { authenticated: true },
        });
        expect(
          (attached.provider as unknown as { authState: boolean }).authState,
        ).toBe(true);
        expect(attached.postMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'qwenSubscriptionActivationResult' }),
        );
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authSuccess',
        });
      },
    );

    // 【補足】バックエンドが 403（このアカウントはモデルにアクセスできない）を返した場合、エラー本文
    // （errorStage、retryAfterMs などのメタデータ）をそのまま Webview に渡し、認証画面は閉じないこと。
    // Webview 側はこの情報で「いつ再試行できるか」などを表示する。
    it('forwards backend model permission metadata instead of closing sidebar authentication', async () => {
      const attached = await openSidebar();
      const body = {
        code: 'request_failed',
        message: 'This account cannot access models.',
        errorStage: 'models',
        errorStatus: 403,
        retryAfterMs: 30_000,
      };
      attached.calls.activate.mockRejectedValueOnce({ status: 403, body });
      await attached.messageHandler?.({
        type: 'qwenSubscriptionActivate',
        data: { flowId: attached.flowId, requestId: 'request' },
      });
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'qwenSubscriptionActivationResult',
        data: {
          flowId: attached.flowId,
          requestId: 'request',
          error: true,
          body,
        },
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'qwenSubscriptionClosed' }),
      );
      expect(attached.calls.setModel).not.toHaveBeenCalled();
    });

    // 【補足】subscription_required（有料会員でない）で拒否された場合も、サブスクリプション画面に留めて
    // エラー結果を返すこと（加入案内を表示するため）。認証済み扱い（authState: true）にはしない。
    it('keeps a membership rejection in the subscription flow', async () => {
      const code = 'subscription_required';
      const attached = await openSidebar();
      attached.calls.activate.mockRejectedValueOnce({ body: { code } });
      await attached.messageHandler?.({
        type: 'qwenSubscriptionActivate',
        data: { flowId: attached.flowId, requestId: 'request' },
      });
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'qwenSubscriptionActivationResult',
        data: {
          flowId: attached.flowId,
          requestId: 'request',
          error: true,
          body: { code },
        },
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'qwenSubscriptionClosed' }),
      );
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authState',
        data: { authenticated: true },
      });
    });

    // 【補足】上の「遅れて届く成功」の失敗版。状況が変わった後で「モデルなし」エラーが届いても、
    // モデル切り替え・モデル選択・認証済み通知のどれも行わないこと。
    it.each(['session', 'workspace', 'cancel'])(
      'ignores a late model failure after %s',
      async (change) => {
        const attached = await openSidebar();
        let fail!: () => void;
        attached.calls.activate.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              fail = () =>
                reject({ body: { code: 'subscription_models_unavailable' } });
            }),
        );
        const pending = attached.messageHandler?.({
          type: 'qwenSubscriptionActivate',
          data: { flowId: attached.flowId, requestId: 'request' },
        });
        await vi.waitFor(() =>
          expect(attached.calls.activate).toHaveBeenCalledOnce(),
        );
        if (change === 'session')
          await attached.messageHandler?.({
            type: 'webShellSessionChanged',
            data: { workspaceCwd: '/workspace-a', sessionId: 'session-b' },
          });
        else if (change === 'workspace')
          await daemonMocks.instances[0].start('', '/workspace-b');
        else
          await attached.messageHandler?.({
            type: 'qwenSubscriptionCancel',
            data: { flowId: attached.flowId },
          });
        fail();
        await pending;
        expect(attached.calls.setModel).not.toHaveBeenCalled();
        expect(subscriptionMocks.pickModel).not.toHaveBeenCalled();
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authState',
          data: { authenticated: true },
        });
      },
    );

    // 【補足】ネイティブのアカウント操作（アップグレードなど）が「現在のモデルがサブスクリプションのものか」を判定する
    // isSubscriptionModel() の問い合わせ先を検証する:
    // - セッションがある: そのセッションのコンテキスト（sessionContext）の authType を見る（ここでは openai なので false）。
    // - セッションがない: ワークスペースの現在のプロバイダー（workspaceProviders）を見る（qwen-subscription なので true）。
    it.each([null, 'session-a'])(
      'checks the selected model scope for native commands (session: %s)',
      async (sessionId) => {
        const attached = await setup(sessionId);
        const owner = (
          attached.provider as unknown as {
            subscriptionRuntime: { client: DaemonClient };
          }
        ).subscriptionRuntime;
        const calls = stubActivation({ transport: owner.client });
        const context = vi
          .spyOn(owner.client, 'sessionContext')
          .mockResolvedValue({
            v: 1,
            sessionId: 'session-a',
            workspaceCwd: '/workspace-a',
            state: { _meta: { authType: 'openai' } },
          });
        subscriptionMocks.run.mockImplementation(async (options) => {
          expect(await options.isSubscriptionModel()).toBe(sessionId === null);
          return { kind: 'unavailable' };
        });
        await attached.provider.startSubscriptionAction('upgrade');
        if (sessionId) {
          expect(context).toHaveBeenCalledWith(sessionId, expect.any(String));
          expect(calls.providers).not.toHaveBeenCalled();
        } else {
          expect(calls.providers).toHaveBeenCalledOnce();
          expect(context).not.toHaveBeenCalled();
        }
      },
    );

    // 【補足】ネイティブのアカウント操作の実行中に、使用中のモデル接続が変わった（'webShellModelChanged' で
    // authType またはモデル ID が変化した）場合、その操作を AbortSignal で中断すること。
    // 中断された操作が 'authSignedOut' を送らないことも確認する。
    it.each(['qwen-subscription', 'openai'])(
      'cancels a pending native action when the active model connection changes to %s',
      async (authType) => {
        const attached = await setup();
        await attached.messageHandler?.({
          type: 'webShellModelChanged',
          data: {
            workspaceCwd: '/workspace-a',
            modelId: 'model-a',
            authType: 'qwen-subscription',
          },
        });
        let signal!: AbortSignal;
        subscriptionMocks.run.mockImplementation((options) => {
          signal = options.signal;
          return new Promise((resolve) =>
            signal.addEventListener(
              'abort',
              () => resolve({ kind: 'cancelled' }),
              { once: true },
            ),
          );
        });
        const pending = attached.provider.startSubscriptionAction('upgrade');
        await attached.messageHandler?.({
          type: 'webShellModelChanged',
          data: {
            workspaceCwd: '/workspace-a',
            modelId: authType === 'openai' ? 'model-a' : 'model-b',
            authType,
          },
        });
        await pending;
        expect(signal.aborted).toBe(true);
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authSignedOut',
        });
      },
    );

    // 【補足】公開 API の startSubscriptionAction('logout' | 'upgrade') が、ネイティブのアカウント操作（runNativeSubscriptionAction）を
    // 中断用の AbortSignal 付きで呼ぶこと。logout 成功時は 'authSignedOut' を送り、どちらでも authSuccess は送らない。
    it.each(['logout', 'upgrade'] as const)(
      'runs public %s action in the native controller',
      async (action) => {
        const attached = await setup();
        subscriptionMocks.run.mockResolvedValue({
          kind: action === 'logout' ? 'signed-out' : 'upgrade-opened',
        });
        await attached.provider.startSubscriptionAction(action);
        expect(subscriptionMocks.run).toHaveBeenCalledWith(
          expect.objectContaining({ action, signal: expect.any(AbortSignal) }),
        );
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authSuccess',
        });
        if (action === 'logout')
          expect(attached.postMessage).toHaveBeenCalledWith({
            type: 'authSignedOut',
          });
      },
    );

    // 【補足】ログアウト処理中に別の操作（upgrade）が要求されても、進行中のログアウトを中断せず、新しい操作は実行しないこと。
    // （ログアウトが途中で止まると、認証情報が中途半端に残る恐れがある）
    it('preserves a pending logout and refuses a concurrent upgrade action', async () => {
      const attached = await setup();
      let finish!: (result: NativeSubscriptionActionResult) => void;
      subscriptionMocks.run.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = attached.provider.startSubscriptionAction('logout');
      const previousSignal = subscriptionMocks.run.mock.calls[0]![0].signal;
      subscriptionMocks.run.mockResolvedValueOnce({ kind: 'upgrade-opened' });
      await attached.provider.startSubscriptionAction('upgrade');
      expect(previousSignal.aborted).toBe(false);
      expect(subscriptionMocks.run).toHaveBeenCalledOnce();
      finish({ kind: 'signed-out' });
      await pending;
      expect(attached.postMessage).toHaveBeenCalledWith({
        type: 'authSignedOut',
      });
      expect(attached.postMessage).not.toHaveBeenCalledWith({
        type: 'authSuccess',
      });
    });

    // 【補足】Web Shell の起動（webShellReady）が終わる前にコマンドパレットから操作が要求された場合、エラーにせず、
    // 起動完了を待ってから実行すること（subscriptionRuntimeWaiters による待ち合わせ）。
    it('allows a palette action while a newly opened provider is still bootstrapping', async () => {
      const attached = await setupAttachedProvider({
        captureMessageHandler: true,
        context: createSessionStateContext({}),
      });
      subscriptionMocks.run.mockResolvedValue({ kind: 'upgrade-opened' });
      let failure: unknown;
      const pending = attached.provider
        .startSubscriptionAction('upgrade')
        .catch((error: unknown) => {
          failure = error;
        });
      await attached.messageHandler?.({ type: 'webShellReady' });
      await pending;
      expect(failure).toBeUndefined();
      expect(subscriptionMocks.run).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'upgrade' }),
      );
    });

    // 【補足】起動完了を待っている操作は、ビューが破棄されたりワークスペースフォルダーがなかったりして起動できない場合、
    // いつまでも待たせずにエラーで解放すること（Promise が永遠に解決しないリークを防ぐ）。
    it.each(['dispose', 'no-folder'] as const)(
      'releases a pending palette action on bootstrap %s',
      async (reason) => {
        const attached = await setupAttachedProvider({
          captureMessageHandler: true,
          context: createSessionStateContext({}),
        });
        const pending = attached.provider
          .startSubscriptionAction('upgrade')
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        if (reason === 'dispose') attached.provider.dispose();
        else {
          setWorkspaceFolders([]);
          await attached.messageHandler?.({ type: 'webShellReady' });
        }
        expect(await pending).toBeInstanceOf(Error);
        expect(subscriptionMocks.run).not.toHaveBeenCalled();
      },
    );

    // 【補足】ネイティブ操作の結果の伝え方: signed-out なら 'authSignedOut'、cancelled / upgrade-opened なら 'authCancelled'。
    // いずれも authSuccess は送らず、サイドバーのサブスクリプション画面（qwenSubscriptionAuth）にも遷移しないこと。
    it.each(['cancelled', 'upgrade-opened', 'signed-out'] as const)(
      'reports native %s without a success event or sidebar transition',
      async (kind) => {
        const attached = await setup();
        subscriptionMocks.run.mockResolvedValue({ kind });
        const result = await subscriptionMocks.callback!('upgrade');
        expect(result).toBeUndefined();
        expect(attached.postMessage).toHaveBeenCalledWith(
          kind === 'signed-out'
            ? { type: 'authSignedOut' }
            : { type: 'authCancelled' },
        );
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authSuccess',
        });
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'qwenSubscriptionAuth',
        });
      },
    );

    // 【補足】アカウント操作（logout）の途中でセッション/ワークスペースが変わる、またはビューが破棄されたら、
    // 操作を中断（signal.aborted が true）し、後から結果が届いても 'authSignedOut' を送らないこと。
    it.each(['session', 'workspace', 'dispose'] as const)(
      'ignores a late account action after %s changes',
      async (change) => {
        const attached = await setup();
        let finish!: (result: NativeSubscriptionActionResult) => void;
        subscriptionMocks.run.mockImplementation(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        const pending = subscriptionMocks.callback!('logout');
        const signal = subscriptionMocks.run.mock.calls[0]![0].signal;
        if (change === 'session') {
          await attached.messageHandler?.({
            type: 'webShellSessionChanged',
            data: { workspaceCwd: '/workspace-a', sessionId: 'session-b' },
          });
        } else if (change === 'workspace') {
          await daemonMocks.instances[0].start('', '/workspace-b');
        } else {
          attached.provider.dispose();
        }
        expect(signal.aborted).toBe(true);
        finish({ kind: 'signed-out' });
        await expect(pending).resolves.toBeUndefined();
        expect(attached.postMessage).not.toHaveBeenCalledWith({
          type: 'authSignedOut',
        });
      },
    );
  });

  // 【補足】本番/開発どちらの拡張モードでも、'webShellBootstrap' に subscriptionEnabled: true が含まれ、
  // Web Shell 側でサブスクリプション関連のコマンドが使えること。
  it.each([vscode.ExtensionMode.Production, vscode.ExtensionMode.Development])(
    'bootstraps subscription commands in extension mode %s',
    async (extensionMode) => {
      const context = {
        subscriptions: [],
        extensionMode,
        workspaceState: {
          get: vi.fn(() => undefined),
          update: vi.fn().mockResolvedValue(undefined),
        },
      };
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });
      await setup.messageHandler?.({ type: 'webShellReady' });
      expect(setup.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'webShellBootstrap',
          data: expect.objectContaining({ subscriptionEnabled: true }),
        }),
      );
    },
  );

  // 【補足】ワークスペースをシンボリックリンク経由で開いた場合、デーモンには実体パス（canonical）を渡し、
  // セッション ID の保存キーも実体パスで引くこと。一方、Webview に渡す editorWorkspaceCwd はリンク側のパス（alias）のまま。
  // 同じフォルダーをリンク経由と実体パスの両方で開いても、同一のワークスペースとして扱うための正規化。
  it('canonicalizes a symlinked workspace before bootstrapping the daemon', async () => {
    await withSymlinkedWorkspace(async ({ alias, canonical }) => {
      // Seed a restorable id ONLY under the canonical key. The write side keys
      // off the canonical payload, so a read still keyed off the raw alias
      // would split the very identity this PR exists to unify.
      // 復元可能な ID を「実体パスのキーだけ」に入れておく。書き込み側は正規化後のパスをキーにするので、
      // 読み込み側がまだリンクのパスをキーにしていると、このPRが統一しようとしている同一性（同じフォルダー＝同じセッション）が分裂してしまう。
      const context = createSessionStateContext({
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${canonical}`]: 'session-restored-1',
      });
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });
      await setup.messageHandler?.({ type: 'webShellReady' });

      expect(daemonMocks.instances[0].boundCwd).toBe(canonical);
      expect(context.workspaceState.get).toHaveBeenCalledWith(
        `${WEB_SHELL_SESSION_KEY_PREFIX}${canonical}`,
      );
      expect(setup.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'webShellBootstrap',
          data: expect.objectContaining({
            workspaceCwd: canonical,
            // Every `activeEditorChanged` sender posts VS Code's raw
            // `uri.fsPath`, which keeps the alias spelling; the webview needs
            // it to relativize the active file.
            // `activeEditorChanged` を送る箇所はすべて VS Code の生の `uri.fsPath` を送り、そこにはリンク側の表記が残る。
            // Webview はアクティブなファイルを相対パスにするためにそれ（リンク側のパス）を必要とする。
            editorWorkspaceCwd: alias,
            sessionId: 'session-restored-1',
          }),
        }),
      );
    });
  });

  // 【補足】'webShellSessionChanged' で通知されたセッション ID を workspaceState に保存し、
  // Webview の再読み込み（新しいプロバイダーで再度 webShellReady）時にそれを復元すること。
  // その際、セッションの出所を表す付随情報（sessionHistorySource や webShellSessionSource キー）は保存も送信もしないことを確認する。
  it('persists and restores a terminal session without source sidecar state', async () => {
    const context = createSessionStateContext({});
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });
    await setup.messageHandler?.({
      type: 'webShellSessionChanged',
      data: { sessionId: 'terminal-session', workspaceCwd: '/workspace-a' },
    });
    expect(
      context.workspaceState.get(WEB_SHELL_SESSION_KEY_PREFIX + '/workspace-a'),
    ).toBe('terminal-session');

    const reloaded = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });
    await reloaded.messageHandler?.({ type: 'webShellReady' });
    const bootstrap = reloaded.postMessage.mock.calls
      .map(
        ([message]) =>
          message as { type?: string; data?: Record<string, unknown> },
      )
      .find((message) => message.type === 'webShellBootstrap');
    expect(bootstrap?.data?.sessionId).toBe('terminal-session');
    expect(bootstrap?.data).not.toHaveProperty('sessionHistorySource');
    expect(
      context.workspaceState.update.mock.calls.map(([key]) => key),
    ).not.toContain(
      'qwenCode.webShellSessionSource:/workspace-a:terminal-session',
    );
  });

  // 【補足】正規化を導入する前のバージョンでは、リンク側のパスをキーにセッション ID が保存されている。
  // アップグレード後もその ID を読み込んで復元し、さらに古いキーを削除（廃止）することを検証する。
  it('restores a session id persisted under the pre-canonicalization key', async () => {
    await withSymlinkedWorkspace(async ({ alias, canonical }) => {
      // Someone who chatted in this folder before the state key was
      // canonicalized has their id under the raw spelling. Without a legacy
      // read the upgrade silently opens a fresh sidebar conversation.
      // ステートのキーが正規化される前にこのフォルダーでチャットしていた人は、ID が生の表記（リンク側）のキーに入っている。
      // 古いキーを読まないと、アップグレードした途端に何の説明もなく新しいサイドバー会話が開いてしまう。
      const context = createSessionStateContext({
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${alias}`]: 'pre-upgrade-session-id',
      });
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });
      await setup.messageHandler?.({ type: 'webShellReady' });

      expect(setup.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'webShellBootstrap',
          data: expect.objectContaining({
            workspaceCwd: canonical,
            sessionId: 'pre-upgrade-session-id',
          }),
        }),
      );

      // Clearing the session posts `sessionId: undefined` against the
      // canonical cwd, which deletes only the canonical key. Without the
      // legacy entry being retired by the bootstrap above, the next bootstrap
      // resurrects the id the user just cleared.
      // セッションをクリアすると正規化後の cwd に対して `sessionId: undefined` が送られ、消えるのは正規化後のキーだけ。
      // 上の起動処理で古いエントリーが廃止されていなければ、次の起動時にユーザーが消したばかりの ID が復活してしまう。
      await setup.messageHandler?.({
        type: 'webShellSessionChanged',
        data: { sessionId: undefined, workspaceCwd: canonical },
      });
      setup.postMessage.mockClear();
      await setup.messageHandler?.({ type: 'webShellReady' });

      const secondBootstrap = setup.postMessage.mock.calls
        .map(
          ([message]) =>
            message as {
              type?: string;
              data?: { sessionId?: string };
            },
        )
        .find((message) => message.type === 'webShellBootstrap');
      expect(secondBootstrap).toBeDefined();
      expect(secondBootstrap?.data?.sessionId).toBeUndefined();
      expect(context.workspaceState.update).toHaveBeenCalledWith(
        `${WEB_SHELL_SESSION_KEY_PREFIX}${alias}`,
        undefined,
      );
    });
  });

  // 【補足】古いキーを廃止する前に、まず ID を新しい（正規化後の）キーへ移すことを検証する。
  // 起動後、Webview からの 'webShellSessionChanged'（エコー）が届く前にもう一度起動しても、ID が失われないこと。
  it('keeps the binding when the bootstrap is interrupted before the echo', async () => {
    await withSymlinkedWorkspace(async ({ alias, canonical }) => {
      // The canonical key's only other writer (`webShellSessionChanged`) runs
      // after the shell attaches. Retiring the alias without moving the id
      // first would lose the folder->session binding for good if the window
      // reloads inside that window.
      // 正規化後のキーに書き込むもう一つの処理（`webShellSessionChanged`）は、Shell が接続した後に動く。
      // ID を先に移さずに古いキーを廃止すると、その間にウィンドウが再読み込みされた場合、
      // フォルダーとセッションの対応付けが永久に失われてしまう。
      const context = createSessionStateContext({
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${alias}`]: 'pre-upgrade-session-id',
      });
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });

      await setup.messageHandler?.({ type: 'webShellReady' });
      setup.postMessage.mockClear();
      // No `webShellSessionChanged` in between: this is the interrupted path.
      // 間に `webShellSessionChanged` を挟まない。これが「中断された」経路。
      await setup.messageHandler?.({ type: 'webShellReady' });

      const secondBootstrap = setup.postMessage.mock.calls
        .map(
          ([message]) =>
            message as { type?: string; data?: { sessionId?: string } },
        )
        .find((message) => message.type === 'webShellBootstrap');
      expect(secondBootstrap?.data?.sessionId).toBe('pre-upgrade-session-id');
      expect(
        context.workspaceState.get(
          `${WEB_SHELL_SESSION_KEY_PREFIX}${canonical}`,
        ),
      ).toBe('pre-upgrade-session-id');
    });
  });

  // 【補足】古いキーと新しいキーの両方に ID がある場合、新しい（正規化後の）キーの ID を優先し、古いキーは削除だけすること。
  it('does not let the alias id overwrite an existing canonical one', async () => {
    await withSymlinkedWorkspace(async ({ alias, canonical }) => {
      // A user who opened the same folder under both spellings before
      // upgrading has an entry under each. The canonical one is authoritative;
      // the alias is retired without clobbering it.
      // アップグレード前に同じフォルダーを両方の表記で開いたことがあるユーザーは、それぞれのキーにエントリーを持っている。
      // 正規化後のものが正であり、リンク側のエントリーはそれを上書きせずに廃止される。
      const context = createSessionStateContext({
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${canonical}`]: 'canonical-session-id',
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${alias}`]: 'alias-session-id',
      });
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });

      await setup.messageHandler?.({ type: 'webShellReady' });

      const bootstrap = setup.postMessage.mock.calls
        .map(
          ([message]) =>
            message as { type?: string; data?: { sessionId?: string } },
        )
        .find((message) => message.type === 'webShellBootstrap');
      expect(bootstrap?.data?.sessionId).toBe('canonical-session-id');
      expect(
        context.workspaceState.get(
          `${WEB_SHELL_SESSION_KEY_PREFIX}${canonical}`,
        ),
      ).toBe('canonical-session-id');
      expect(
        context.workspaceState.get(`${WEB_SHELL_SESSION_KEY_PREFIX}${alias}`),
      ).toBeUndefined();
    });
  });

  // 【補足】シンボリックリンクでない通常のフォルダーでは、古いキーと新しいキーが同じ文字列になる。
  // この場合に「古いキーの削除」を実行すると、今読んだばかりの ID を消してしまう。削除しないことを確認する。
  // （macOS の /tmp のようにパス自体がリンクを含む場合があるので、realpath で実体パスにしてから使っている）
  it('leaves the stored id alone when the folder is not symlinked', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-vscode-workspace-'));
    const workspace = realpathSync.native(root);
    try {
      // Here the legacy and canonical keys are the same string, so a
      // retirement that is not gated on an alias actually existing would
      // delete the entry it just read.
      // ここでは古いキーと正規化後のキーが同じ文字列なので、「リンク側の表記が実際に存在するか」で廃止処理を制限していないと、
      // 今読んだばかりのエントリーを削除してしまう。
      setWorkspaceFolders([workspace]);
      const context = createSessionStateContext({
        [`${WEB_SHELL_SESSION_KEY_PREFIX}${workspace}`]: 'existing-session-id',
      });
      const setup = await setupAttachedProvider({
        captureMessageHandler: true,
        context,
      });

      await setup.messageHandler?.({ type: 'webShellReady' });

      expect(
        context.workspaceState.get(
          `${WEB_SHELL_SESSION_KEY_PREFIX}${workspace}`,
        ),
      ).toBe('existing-session-id');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】デーモンは拡張コンテキストごとに 1 つを共有し、同時に 1 つのワークスペースにしか紐付かない。
  // 2 つ目のホスト（別のチャット画面）が別フォルダーでデーモンを起動し直すと、1 つ目のホストが使っていたデーモンは置き換えられる。
  // その場合、1 つ目の Webview には 'webShellBootstrapError' で知らせ、切り替えた本人（2 つ目）には知らせないこと。
  it('surfaces the failure to an attached webview when another host switches the shared daemon workspace', async () => {
    const context = createSharedContext();
    const first = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });
    const second = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });

    setWorkspaceFolders(['/workspace-a']);
    await first.messageHandler?.({ type: 'webShellReady' });
    expect(first.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'webShellBootstrap',
        data: expect.objectContaining({ workspaceCwd: '/workspace-a' }),
      }),
    );

    // A second host bootstrapping against another folder replaces the
    // daemon the first webview is streaming against.
    // 2 つ目のホストが別フォルダーで起動処理を行うと、1 つ目の Webview が通信中のデーモンが置き換えられる。
    setWorkspaceFolders(['/workspace-b']);
    await second.messageHandler?.({ type: 'webShellReady' });

    expect(second.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'webShellBootstrap',
        data: expect.objectContaining({ workspaceCwd: '/workspace-b' }),
      }),
    );
    // The first webview must hear about the replacement — its baseUrl and
    // token are dead and nothing else tells it.
    // 1 つ目の Webview は置き換えを知らされなければならない。その baseUrl とトークンはもう使えず、他に知らせる手段がない。
    expect(first.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'webShellBootstrapError' }),
    );
    // The host that triggered the switch must not be told its own daemon died.
    // 切り替えを起こしたホスト自身には「自分のデーモンが落ちた」と知らせてはならない。
    const secondErrors = second.postMessage.mock.calls.filter(
      ([message]) =>
        (message as { type?: string }).type === 'webShellBootstrapError',
    );
    expect(secondErrors).toHaveLength(0);
  });

  // 【補足】同じホストが別フォルダーで起動し直した場合も、自分自身にはエラーを知らせないこと。
  it('does not notify a host about a workspace switch it triggers itself', async () => {
    const context = createSharedContext();
    const host = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });

    setWorkspaceFolders(['/workspace-a']);
    await host.messageHandler?.({ type: 'webShellReady' });
    expect(host.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'webShellBootstrap',
        data: expect.objectContaining({ workspaceCwd: '/workspace-a' }),
      }),
    );

    // The same host re-bootstrapping against another folder (a webview
    // reload with a different active editor) replaces the daemon itself —
    // it must not be told its own daemon died.
    // 同じホストが別フォルダーで起動し直す（アクティブなエディターが変わった状態での Webview 再読み込み）と、
    // デーモンを自ら置き換えることになる。自分のデーモンが落ちたと知らされてはならない。
    setWorkspaceFolders(['/workspace-b']);
    await host.messageHandler?.({ type: 'webShellReady' });

    expect(host.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'webShellBootstrap',
        data: expect.objectContaining({ workspaceCwd: '/workspace-b' }),
      }),
    );
    const errors = host.postMessage.mock.calls.filter(
      ([message]) =>
        (message as { type?: string }).type === 'webShellBootstrapError',
    );
    expect(errors).toHaveLength(0);
  });

  // 【補足】片方のホストが破棄された後にデーモンが終了（exit）した場合、生きている方のホストには通知が届き、
  // 破棄済みのホストには届かないこと。破棄時に自分の購読だけを解除できているかの確認。
  it('keeps notifying live hosts after another host disposes', async () => {
    const context = createSharedContext();
    const first = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });
    const second = await setupAttachedProvider({
      captureMessageHandler: true,
      context,
    });

    await first.messageHandler?.({ type: 'webShellReady' });
    await second.messageHandler?.({ type: 'webShellReady' });

    // A disposed host's subscription must not swallow the crash notice for
    // the hosts still alive.
    // 破棄されたホストの購読が、まだ生きているホストへのクラッシュ通知を握りつぶしてはならない。
    first.provider.dispose();
    const daemon = daemonMocks.instances[0];
    for (const listener of [...daemon.exitListeners]) listener();

    expect(second.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'webShellBootstrapError' }),
    );
    const firstErrors = first.postMessage.mock.calls.filter(
      ([message]) =>
        (message as { type?: string }).type === 'webShellBootstrapError',
    );
    expect(firstErrors).toHaveLength(0);
  });

  // 【補足】postMessage の呼び出し履歴から 'webShellBootstrap' メッセージの data だけを取り出すヘルパー。
  function bootstrapPayloads(postMessage: ReturnType<typeof vi.fn>) {
    return postMessage.mock.calls
      .map(
        ([message]) =>
          message as { type?: string; data?: Record<string, unknown> },
      )
      .filter((message) => message.type === 'webShellBootstrap')
      .map((message) => message.data);
  }

  // 【補足】リモートウィンドウ（SSH 等）では、vscode.env.asExternalUri でデーモンの URL をポート転送後の URL に変換して Webview に渡すこと。
  // トークンは変換せずそのまま渡す。
  it('hands the webview the tunnelled daemon URL in a remote window', async () => {
    mockEnvRemoteName.current = 'ssh-remote';
    mockAsExternalUri.mockResolvedValue({
      toString: () => 'http://localhost:52100',
    });
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    // The daemon binds the loopback of the machine hosting the extension
    // process, but the shell renders on the client, where that address points
    // at the client's own loopback. Only the forwarded URL is reachable.
    // デーモンは拡張プロセスが動いているマシン（リモート側）のループバックで待ち受けるが、Shell の画面はクライアント（手元の PC）で描画され、
    // そこでは同じアドレスがクライアント自身のループバックを指してしまう。届くのは転送後の URL だけ。
    const [bootstrap] = bootstrapPayloads(setup.postMessage);
    expect(bootstrap?.baseUrl).toBe('http://localhost:52100');
    expect(bootstrap?.token).toBe('token-1');
    // The tunnel is resolved from the daemon's own loopback URL, which stays
    // the source of truth for everything the host does with it.
    // 転送 URL はデーモン自身のループバック URL から解決する。拡張ホスト側の処理では、そのループバック URL が引き続き正とされる。
    const resolvedFrom = mockAsExternalUri.mock.calls[0]?.[0] as {
      toString(): string;
    };
    expect(resolvedFrom.toString()).toBe('http://127.0.0.1:4101');
  });

  // 【補足】ローカルウィンドウでは変換不要なので、asExternalUri を呼ばずにループバック URL をそのまま渡すこと。
  it('leaves the daemon URL untouched in a local window', async () => {
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    const [bootstrap] = bootstrapPayloads(setup.postMessage);
    expect(bootstrap?.baseUrl).toBe('http://127.0.0.1:4101');
    expect(mockAsExternalUri).not.toHaveBeenCalled();
  });

  // 【補足】転送 URL はキャッシュせず、起動処理のたびに解決し直すこと（2 回の起動で別々のポートが返る状況を作って確認）。
  it('re-resolves the tunnel on every bootstrap instead of caching it', async () => {
    mockEnvRemoteName.current = 'dev-container';
    mockAsExternalUri
      .mockResolvedValueOnce({ toString: () => 'http://localhost:52100' })
      .mockResolvedValueOnce({ toString: () => 'http://localhost:52101' });
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });
    await setup.messageHandler?.({ type: 'webShellReady' });

    // A restarted extension host forwards to a fresh client-side port, so a
    // cached resolution would point every later panel at a dead one.
    // 拡張ホストが再起動するとクライアント側の転送ポートが新しくなるので、キャッシュした結果を使うと以降のパネルがすべて使えないポートを指してしまう。
    expect(
      bootstrapPayloads(setup.postMessage).map((data) => data?.baseUrl),
    ).toEqual(['http://localhost:52100', 'http://localhost:52101']);
  });

  // 【補足】Host ゲートの事前確認（probePreAuthHostGateRejection）が「拒否される」と答えた場合、
  // Shell を中途半端に起動せず、理由 'daemonPreAuthHostGate' 付きの 'webShellBootstrapError' を 1 回だけ送って案内を出すこと。
  it('fails fast with guidance when the Host gate rejects the forwarded authority', async () => {
    // The client-side forwarded port (52100) differs from the daemon's bound
    // port (4101): the webview's browser would send `Host: localhost:52100`
    // and the pre-auth Host gate would 403 every daemon call — opaquely,
    // because the gate sits ahead of CORS. The host-side probe sees it.
    // クライアント側の転送ポート（52100）がデーモンの待受ポート（4101）と異なる。Webview のブラウザは `Host: localhost:52100` を送り、
    // 認証前 Host ゲートはデーモンへの呼び出しをすべて 403 で拒否する。ゲートは CORS より手前にあるため、ブラウザからは理由が見えない。
    // 拡張ホスト側からの事前確認なら、それを検知できる。
    mockEnvRemoteName.current = 'ssh-remote';
    mockAsExternalUri.mockResolvedValue({
      toString: () => 'http://localhost:52100',
    });
    mockProbePreAuthHostGateRejection.mockResolvedValue(true);
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    // The probe asks the gate about the exact authority the browser will
    // send, against the daemon's own loopback URL.
    // 事前確認では、ブラウザが送るのとまったく同じ authority について、デーモン自身のループバック URL に問い合わせる。
    expect(mockProbePreAuthHostGateRejection).toHaveBeenCalledWith(
      'http://127.0.0.1:4101',
      'localhost:52100',
    );
    // Deterministic config breakage: guidance, not a half-booted shell.
    // 確定的な構成不備なので、中途半端に起動した Shell ではなく案内を出す。
    expect(bootstrapPayloads(setup.postMessage)).toHaveLength(0);
    const errors = setup.postMessage.mock.calls
      .map(
        ([message]) => message as { type?: string; data?: { reason?: string } },
      )
      .filter((message) => message.type === 'webShellBootstrapError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toEqual({ reason: 'daemonPreAuthHostGate' });
  });

  // 【補足】転送ポートが待受ポートと同じ（4101）などで Host ゲートが受け入れる場合は、エラーなしで通常どおり起動すること。
  it('bootstraps normally when the Host gate accepts the forwarded authority', async () => {
    mockEnvRemoteName.current = 'ssh-remote';
    mockAsExternalUri.mockResolvedValue({
      toString: () => 'http://localhost:4101',
    });
    mockProbePreAuthHostGateRejection.mockResolvedValue(false);
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    const [bootstrap] = bootstrapPayloads(setup.postMessage);
    expect(bootstrap?.baseUrl).toBe('http://localhost:4101');
    const errors = setup.postMessage.mock.calls.filter(
      ([message]) =>
        (message as { type?: string }).type === 'webShellBootstrapError',
    );
    expect(errors).toHaveLength(0);
  });

  // 【補足】セキュリティ上の検証: Codespaces のようなブラウザベースのリモートでは、asExternalUri が外部の中継ドメインを返す。
  // 起動情報にはデーモンの Bearer トークンが含まれるため、ループバック（localhost 等）以外の URL では起動せずエラーにすること。
  it('refuses a resolution that is not a forwarded loopback address', async () => {
    // A browser-based remote resolves to a relay origin. The bootstrap payload
    // carries the daemon's bearer token, so it must not be handed to a webview
    // pointed at a third-party host.
    // ブラウザベースのリモートでは、解決結果が中継サーバーのオリジンになる。起動情報にはデーモンの Bearer トークンが含まれるので、
    // 第三者のホストを向いた Webview に渡してはならない。
    mockEnvRemoteName.current = 'codespaces';
    mockAsExternalUri.mockResolvedValue({
      toString: () => 'https://4101-space.app.github.dev',
    });
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    expect(bootstrapPayloads(setup.postMessage)).toHaveLength(0);
    const errors = setup.postMessage.mock.calls
      .map(
        ([message]) =>
          message as { type?: string; data?: { message?: string } },
      )
      .filter((message) => message.type === 'webShellBootstrapError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data?.message).toContain(
      'not a forwarded loopback address',
    );
  });

  // 【補足】転送先が IPv6 のループバック（[::1]）の場合、Webview の CSP（Content Security Policy、接続先の許可リスト）で
  // 表現できないため、接続できない旨のエラーで起動を止めること（起動しても通信がすべて CSP で遮断されるだけなので）。
  it('refuses an IPv6 loopback that the webview CSP cannot express', async () => {
    mockEnvRemoteName.current = 'ssh-remote';
    mockAsExternalUri.mockResolvedValue({
      toString: () => 'http://[::1]:52100',
    });
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
      context: createSharedContext(),
    });

    await setup.messageHandler?.({ type: 'webShellReady' });

    expect(bootstrapPayloads(setup.postMessage)).toHaveLength(0);
    const errors = setup.postMessage.mock.calls
      .map(
        ([message]) =>
          message as { type?: string; data?: { message?: string } },
      )
      .filter((message) => message.type === 'webShellBootstrapError');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data?.message).toContain(
      'cannot connect to an IPv6 literal',
    );
  });
});

// 【補足】権限確認（permission）ブリッジのテスト。エージェントがファイル編集などを行う前に、ユーザーの承認を求める仕組みがある。
// Web Shell 方式では承認待ちの状態を Webview が持っており、'webShellPermissionState' で拡張ホストに知らせる。
// 一方、VS Code の差分エディター（diff）上の「承認/却下」コマンドは拡張ホスト側で実行されるため、
// respondToPendingPermission() で決定（allow / reject）を、その承認要求を持つ Webview に 'webShellPermissionDecision' として中継する。
// ここでは「正しい Webview に、正しい requestId で、条件を満たすときだけ」中継することを検証する。
// （誤った中継は、ユーザーが見ていない操作を勝手に承認することにつながるため、セキュリティ上重要）
describe('WebViewProvider web-shell permission bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQwenAgentManagerInstances.length = 0;
    mockGetPanel.mockReturnValue(null);
    mockConfigGet.mockImplementation(
      (_key: string, defaultValue: unknown) => defaultValue,
    );
    vi.spyOn(
      WebViewProvider.prototype as unknown as {
        initializeAgentConnection: () => Promise<void>;
      },
      'initializeAgentConnection',
    ).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】サイドバーを接続し、Webview から「requestId の承認待ちがある」状態を通知した直後の状態を作るヘルパー。
  async function setupPendingWebShellPermission(requestId = 'req-1') {
    const setup = await setupAttachedProvider({
      captureMessageHandler: true,
    });
    await setup.messageHandler?.({
      type: 'webShellPermissionState',
      data: { pending: true, requestId },
    });
    return setup;
  }

  // 【補足】postMessage の履歴から 'webShellPermissionDecision'（承認/却下の中継）だけを抜き出すヘルパー。
  function decisionCalls(postMessage: ReturnType<typeof vi.fn>) {
    return postMessage.mock.calls.filter(
      ([message]) =>
        (message as { type?: string }).type === 'webShellPermissionDecision',
    );
  }

  // 【補足】承認（allow）は、その承認要求を持つ（所有する）Webview に送ること。
  // 別のパネルがアクティブであっても、そちらには送らない。
  it('routes accept to the request-owner webview', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();
    const activePostMessage = vi.fn();
    mockGetPanel.mockReturnValue({
      webview: { postMessage: activePostMessage },
    } as never);

    provider.respondToPendingPermission('allow', {
      fromDiffEditor: true,
      permissionRequestId: 'req-1',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'webShellPermissionDecision',
      data: { decision: 'allow', requestId: 'req-1' },
    });
    expect(decisionCalls(activePostMessage)).toHaveLength(0);
  });

  // 【補足】差分エディターでのキャンセルは、Web Shell 側では却下（reject）として伝えること。
  it('routes cancel as a reject decision', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();

    provider.respondToPendingPermission('cancel', {
      fromDiffEditor: true,
      permissionRequestId: 'req-1',
    });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'webShellPermissionDecision',
      data: { decision: 'reject', requestId: 'req-1' },
    });
  });

  // 【補足】どの承認要求に対する操作か（requestId）が分からない場合は、何も中継しないこと（推測で承認しない）。
  it('does not vote when a diff command has no exact request id', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();

    provider.respondToPendingPermission('allow', {
      fromDiffEditor: true,
    });

    expect(decisionCalls(postMessage)).toHaveLength(0);
  });

  // 【補足】まだ対応付けのない requestId は、所有者の Webview にもアクティブなパネルにも送らないこと。
  // 「とりあえずアクティブな画面に送る」というフォールバックをしないことの確認。
  it('does not route an unknown request id to the active webview', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();
    const activePostMessage = vi.fn();
    mockGetPanel.mockReturnValue({
      webview: { postMessage: activePostMessage },
    } as never);

    provider.respondToPendingPermission('allow', {
      fromDiffEditor: true,
      permissionRequestId: 'req-not-yet-mapped',
    });

    expect(decisionCalls(postMessage)).toHaveLength(0);
    expect(decisionCalls(activePostMessage)).toHaveLength(0);
  });

  it('does not vote when the trigger is the original workspace file', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();

    // qwen.diff.isVisible is also true on the user's own file while a diff
    // is open, so Ctrl+S there invokes qwen.diff.accept with a file: uri.
    // That must not resolve an approval the user may never have looked at.
    // 差分を開いている間は、ユーザー自身の（元の）ファイル上でも qwen.diff.isVisible が true になる。
    // そのためそこで Ctrl+S を押すと、file: の URI で qwen.diff.accept が呼ばれてしまう。
    // それによって、ユーザーが見てもいない承認要求が解決されてはならない。
    // 【補足】fromDiffEditor: false の場合と、オプションなしの場合の両方で中継されないことを確認する。
    provider.respondToPendingPermission('allow', {
      fromDiffEditor: false,
      permissionRequestId: 'req-1',
    });
    provider.respondToPendingPermission('allow');

    expect(decisionCalls(postMessage)).toHaveLength(0);
  });

  // 【補足】承認用の差分エディターが閉じられたことを、'permissionDiffClosed'（data.requestId 付き）で Webview に伝えること。
  it('relays a permission diff dismissal to the webview under requestId', async () => {
    const { postMessage, provider } = await setupPendingWebShellPermission();

    provider.notifyPermissionDiffClosed('req-1');

    // The receiver in the webview reads data.requestId only and treats any
    // other key as "not a dismissal", so the rename this wire invites has to
    // be pinned here.
    // Webview 側の受信処理は data.requestId だけを読み、それ以外のキーは「閉じられた通知ではない」として扱う。
    // このメッセージはキー名の変更（リネーム）を招きやすいので、ここでキー名を固定しておく必要がある。
    expect(postMessage).toHaveBeenCalledWith({
      type: 'permissionDiffClosed',
      data: { requestId: 'req-1' },
    });
  });

  // 【補足】Webview から承認待ちの状態がまだ届いていない段階では、requestId が指定されていても中継しないこと。
  it('does not vote before permission ownership state arrives', async () => {
    const setup = await setupAttachedProvider({ captureMessageHandler: true });

    setup.provider.respondToPendingPermission('allow', {
      fromDiffEditor: true,
      permissionRequestId: 'req-1',
    });

    expect(decisionCalls(setup.postMessage)).toHaveLength(0);
  });

  // 【補足】hasPendingPermission() が、Webview から送られた承認待ち状態（pending: true / false）に追従すること。
  it('reports hasPendingPermission from the webview-pushed state', async () => {
    const setup = await setupAttachedProvider({ captureMessageHandler: true });

    // The extension command gate consults hasPendingPermission() before
    // asking the provider to vote; it must track the state the webview
    // pushes, not only the legacy ACP resolver.
    // 拡張側のコマンドの入口判定（gate）は、プロバイダーに決定を依頼する前に hasPendingPermission() を確認する。
    // したがってこれは、従来の ACP 方式の承認待ち（resolver）だけでなく、Webview が送ってくる状態にも追従しなければならない。
    expect(setup.provider.hasPendingPermission()).toBe(false);

    await setup.messageHandler?.({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-1' },
    });
    expect(setup.provider.hasPendingPermission()).toBe(true);

    await setup.messageHandler?.({
      type: 'webShellPermissionState',
      data: { pending: false },
    });
    expect(setup.provider.hasPendingPermission()).toBe(false);
  });

  // 【補足】承認待ちのまま Webview（ビュー）が閉じられたら、承認待ちフラグを解除すること。
  // viewDisposeListeners のリスナーを呼んで「ビューが破棄された」状況を再現している。
  it('clears the pending flag when the hosting view is disposed', async () => {
    const setup = await setupAttachedProvider({ captureMessageHandler: true });

    await setup.messageHandler?.({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-1' },
    });
    expect(setup.provider.hasPendingPermission()).toBe(true);

    for (const listener of setup.viewDisposeListeners) listener();

    // Without a webview there is no route for the decision; leaving the
    // ownership entry would let a diff-editor accept find hasPendingPermission()
    // true, skip the vote, and close the diff while the daemon stays
    // blocked. The panel dispose path already resets it; the view-hosted
    // path must too.
    // Webview がなければ決定を届ける経路がない。所有者の情報を残したままだと、差分エディターでの承認が
    // hasPendingPermission() を true と判断して（中継の）投票を飛ばし、デーモンがブロックされたまま差分だけが閉じてしまう。
    // パネル（エディタータブ）の破棄処理ではすでにリセットしているので、ビュー（サイドバー）の経路でも同様にリセットする必要がある。
    expect(setup.provider.hasPendingPermission()).toBe(false);
  });
});
