import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChannelBaseOptions } from '@qwen-code/channel-base';

// 【補足】このファイルの役割: start.ts の `qwen channel start [name]` コマンド（単独起動のチャネルサービス）のテスト。
// start.ts は次の流れでチャネル（Telegram 等のチャットサービスとの接続）を起動する:
//   1. 設定読み込み・プロキシ解決（resolveProxy）・qwen serve 管理中かの確認
//   2. AcpBridge（エージェント本体の CLI を子プロセスで動かし ACP で通信する橋渡し）と SessionRouter
//      （チャットの会話とエージェントのセッションの対応表）を作成
//   3. チャネルを作成して connect、PID ファイル（service.pid）を書き込み、定期実行スケジューラーを開始
//   4. SIGINT/SIGTERM でシャットダウン（チャネル切断 → 排出（drain）待ち → ブリッジ停止 → PID ファイル削除 → exit）
//   5. ブリッジが落ちたら新しいブリッジを起動しセッションを復元（クラッシュ復旧）
// 依存モジュール（undici・コア・設定・PID ファイル・出力ヘルパー・チャネル基盤）はすべてモックにし、
// Promise の解決タイミングをテスト側で制御して、シャットダウン・復旧の順序と排他を検証する。
// 名前を指定すると 1 チャネルだけ（single-channel）、省略すると設定済みの全チャネル（start-all）を起動する。

// 【補足】vi.mock の工場関数（ファイル先頭へ巻き上げられる）から参照するモック関数は vi.hoisted で先に用意する。
// mockAcpBridge・mockSessionRouter・mockChannelLoopStore・mockChannelLoopScheduler はコンストラクターの代わりで、
// `new` されるとメソッドのモックを持つオブジェクトを返す。
// mockNextFireTime は、2 月 31 日（決して来ない日付）の cron 式だけ例外を投げるように作ってある。
const mockSetGlobalDispatcher = vi.hoisted(() => vi.fn());
const mockEnvHttpProxyAgent = vi.hoisted(() =>
  vi.fn((opts: { httpProxy: string; httpsProxy: string }) => ({
    proxyUrl: opts.httpProxy,
  })),
);
const mockNormalizeProxyUrl = vi.hoisted(() => vi.fn((url?: string) => url));
const mockStorageGetGlobalQwenDir = vi.hoisted(() =>
  vi.fn(() => '/tmp/qwen-home'),
);
const mockReadChannelMemory = vi.hoisted(() => vi.fn());
const mockGetChannelMemoryRevision = vi.hoisted(() => vi.fn());
const mockListChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockAddChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockUpdateChannelMemoryEntry = vi.hoisted(() => vi.fn());
const mockRemoveChannelMemoryEntries = vi.hoisted(() => vi.fn());
const mockClearChannelMemory = vi.hoisted(() => vi.fn());
const mockRecordChannelMemoryRecallMetrics = vi.hoisted(() => vi.fn());
const mockParseCron = vi.hoisted(() => vi.fn());
const mockNextFireTime = vi.hoisted(() =>
  vi.fn((cron: string) => {
    if (cron === '0 0 31 2 *') {
      throw new Error('No next fire time');
    }
    return new Date('2026-01-01T00:00:00.000Z');
  }),
);
const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockGetExtensionManager = vi.hoisted(() => vi.fn());
const mockReadServiceInfo = vi.hoisted(() => vi.fn());
const mockWriteServiceInfo = vi.hoisted(() => vi.fn());
const mockRemoveServiceInfo = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStdoutLineSafe = vi.hoisted(() => vi.fn());
const mockIgnoreBrokenPipe = vi.hoisted(() => vi.fn());
const mockFindCliEntryPath = vi.hoisted(() => vi.fn());
const mockParseChannelConfig = vi.hoisted(() => vi.fn());
const mockGetPlugin = vi.hoisted(() => vi.fn());
const mockRegisterPlugin = vi.hoisted(() => vi.fn());
const mockChannelConnect = vi.hoisted(() => vi.fn());
const mockChannelDisconnect = vi.hoisted(() => vi.fn());
const mockChannelSetBridge = vi.hoisted(() => vi.fn());
const mockChannelOnToolCall = vi.hoisted(() => vi.fn());
const mockChannelDispatchToolCall = vi.hoisted(() => vi.fn());
const mockChannelOnSessionDied = vi.hoisted(() => vi.fn());
const mockChannelOnBridgeDisconnected = vi.hoisted(() => vi.fn());
const mockCreateChannel = vi.hoisted(() => vi.fn());
const mockBridgeStart = vi.hoisted(() => vi.fn());
const mockBridgeStop = vi.hoisted(() => vi.fn());
const mockBridgeOn = vi.hoisted(() => vi.fn());
const mockAcpBridge = vi.hoisted(() =>
  vi.fn(() => ({
    on: mockBridgeOn,
    start: mockBridgeStart,
    stop: mockBridgeStop,
  })),
);
const mockSanitizeLogText = vi.hoisted(() =>
  vi.fn((text: string, maxLen: number) =>
    String(text).slice(0, maxLen).replace(/\n/g, '\\n').replace(/\r/g, ' '),
  ),
);
const mockRouterClearAll = vi.hoisted(() => vi.fn());
const mockRouterGetTarget = vi.hoisted(() => vi.fn());
const mockRouterHandleSessionDied = vi.hoisted(() => vi.fn());
const mockRouterRestoreSessions = vi.hoisted(() => vi.fn());
const mockRouterSetBridge = vi.hoisted(() => vi.fn());
const mockRouterSetChannelApprovalMode = vi.hoisted(() => vi.fn());
const mockRouterSetChannelScope = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreCreate = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreCreateForTarget = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreListForTarget = vi.hoisted(() => vi.fn());
const mockChannelLoopStoreDisable = vi.hoisted(() => vi.fn());
const mockChannelLoopStore = vi.hoisted(() =>
  vi.fn(() => ({
    create: mockChannelLoopStoreCreate,
    createForTarget: mockChannelLoopStoreCreateForTarget,
    listForTarget: mockChannelLoopStoreListForTarget,
    disable: mockChannelLoopStoreDisable,
  })),
);
const mockChannelLoopSchedulerStart = vi.hoisted(() => vi.fn());
const mockChannelLoopSchedulerStop = vi.hoisted(() => vi.fn());
const mockChannelLoopSchedulerMarkRecovery = vi.hoisted(() => vi.fn());
const mockChannelLoopScheduler = vi.hoisted(() =>
  vi.fn((_options?: unknown) => ({
    start: mockChannelLoopSchedulerStart,
    stop: mockChannelLoopSchedulerStop,
    markBridgeRecovery: mockChannelLoopSchedulerMarkRecovery,
  })),
);
const mockSessionRouter = vi.hoisted(() =>
  vi.fn(() => ({
    clearAll: mockRouterClearAll,
    getTarget: mockRouterGetTarget,
    handleSessionDied: mockRouterHandleSessionDied,
    restoreSessions: mockRouterRestoreSessions,
    setBridge: mockRouterSetBridge,
    setChannelApprovalMode: mockRouterSetChannelApprovalMode,
    setChannelScope: mockRouterSetChannelScope,
  })),
);

// 【補足】start.ts が import するモジュールを上のモック関数に差し替える。実際のネットワーク接続・
// 子プロセス起動・ファイル書き込みは一切行わない。
vi.mock('undici', () => ({
  EnvHttpProxyAgent: mockEnvHttpProxyAgent,
  setGlobalDispatcher: mockSetGlobalDispatcher,
}));

vi.mock('@qwen-code/qwen-code-core', () => ({
  addChannelMemoryEntries: mockAddChannelMemoryEntries,
  clearChannelMemory: mockClearChannelMemory,
  getChannelMemoryRevision: mockGetChannelMemoryRevision,
  listChannelMemoryEntries: mockListChannelMemoryEntries,
  nextFireTime: mockNextFireTime,
  normalizeProxyUrl: mockNormalizeProxyUrl,
  parseCron: mockParseCron,
  readChannelMemory: mockReadChannelMemory,
  recordChannelMemoryRecallMetrics: mockRecordChannelMemoryRecallMetrics,
  removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
  updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
  Storage: {
    getGlobalQwenDir: mockStorageGetGlobalQwenDir,
  },
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('../extensions/utils.js', () => ({
  getExtensionManager: mockGetExtensionManager,
}));

vi.mock('./pidfile.js', () => ({
  readServiceInfo: mockReadServiceInfo,
  removeServiceInfo: mockRemoveServiceInfo,
  writeServiceInfo: mockWriteServiceInfo,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: mockIgnoreBrokenPipe,
  writeStderrLine: mockWriteStderrLine,
  writeStdoutLine: mockWriteStdoutLine,
  writeStdoutLineSafe: mockWriteStdoutLineSafe,
}));

vi.mock('./config-utils.js', () => ({
  findCliEntryPath: mockFindCliEntryPath,
  parseChannelConfig: mockParseChannelConfig,
}));

vi.mock('./channel-registry.js', () => ({
  getPlugin: mockGetPlugin,
  registerPlugin: mockRegisterPlugin,
}));

vi.mock('@qwen-code/channel-base', () => ({
  AcpBridge: mockAcpBridge,
  ChannelLoopScheduler: mockChannelLoopScheduler,
  ChannelLoopStore: mockChannelLoopStore,
  sanitizeLogText: mockSanitizeLogText,
  SessionRouter: mockSessionRouter,
}));

import {
  BRIDGE_SESSION_RESTORE_TIMEOUT_MS,
  CHANNEL_DISCONNECT_DRAIN_MS,
  resolveExtensionChannelEntrySpecifier,
  resolveProxy,
  startCommand,
} from './start.js';

// 【補足】handler の第 1 引数の型を取り出す（NonNullable で undefined を除き、Parameters<...>[0] で第 1 引数の型）。
type StartCommandArgs = Parameters<NonNullable<typeof startCommand.handler>>[0];

// 【補足】yargs のパースを通さず handler を直接呼ぶヘルパー。name を渡すと単一チャネル、渡さないと全チャネル起動。
const invokeStartHandler = async (
  args: Partial<StartCommandArgs>,
): Promise<void> => {
  const handler = startCommand.handler;
  if (!handler) {
    throw new Error('startCommand handler is missing');
  }
  await handler({ _: [], $0: 'qwen', ...args } as StartCommandArgs);
};

// 【補足】parseChannelConfig が返す解析済み設定と、createChannel が返す偽チャネルの既定値。
// 個々のテストは `{ ...mockChannel, connect: ..., waitForDisconnect: ... }` のように一部だけ差し替えて使う。
const mockParsedChannelConfig = {
  cwd: '/tmp/qwen-channel-test',
  model: 'qwen-test-model',
  sessionScope: 'user',
  type: 'telegram',
};

const mockChannel = {
  connect: mockChannelConnect,
  disconnect: mockChannelDisconnect,
  onSessionDied: mockChannelOnSessionDied,
  onToolCall: mockChannelOnToolCall,
  dispatchToolCall: mockChannelDispatchToolCall,
  onBridgeDisconnected: mockChannelOnBridgeDisconnected,
  setBridge: mockChannelSetBridge,
};

// 【補足】各テスト前の既定設定。重要なのは mockChannelConnect が既定で失敗（reject）すること:
// チャネル作成までは進むが接続で失敗して終了コード 1 になるので、多くのテストは
// `rejects.toThrow('process.exit: 1')` で起動を打ち切ったうえで、createChannel に渡された引数などを検査する。
// 接続成功が必要なテストは個別に mockResolvedValue で上書きする。
// プロキシ・cron 関係の環境変数も消して実行環境の影響を排除する。
beforeEach(() => {
  vi.clearAllMocks();
  mockBridgeStart.mockResolvedValue(undefined);
  mockChannelConnect.mockRejectedValue(new Error('stop after channel setup'));
  mockCreateChannel.mockReturnValue(mockChannel);
  mockFindCliEntryPath.mockReturnValue('/tmp/qwen-cli-entry.js');
  mockGetExtensionManager.mockResolvedValue({ getLoadedExtensions: () => [] });
  mockGetPlugin.mockResolvedValue({ createChannel: mockCreateChannel });
  mockLoadSettings.mockReturnValue({ merged: { channels: {} } });
  mockNormalizeProxyUrl.mockImplementation((url?: string) => url);
  mockNextFireTime.mockImplementation((cron: string) => {
    if (cron === '0 0 31 2 *') {
      throw new Error('No next fire time');
    }
    return new Date('2026-01-01T00:00:00.000Z');
  });
  mockParseChannelConfig.mockResolvedValue(mockParsedChannelConfig);
  mockReadServiceInfo.mockReturnValue(null);
  mockRouterGetTarget.mockReturnValue(undefined);
  mockRouterRestoreSessions.mockResolvedValue({ failed: 0, restored: 0 });
  mockStorageGetGlobalQwenDir.mockReturnValue('/tmp/qwen-home');
  mockChannelLoopStoreCreate.mockResolvedValue({ id: 'job-1' });
  mockChannelLoopStoreCreateForTarget.mockResolvedValue({ id: 'job-1' });
  mockChannelLoopStoreListForTarget.mockResolvedValue([]);
  mockChannelLoopStoreDisable.mockResolvedValue(true);
  delete process.env['HTTPS_PROXY'];
  delete process.env['https_proxy'];
  delete process.env['HTTP_PROXY'];
  delete process.env['http_proxy'];
  delete process.env['QWEN_CODE_DISABLE_CRON'];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// 【補足】プロキシの優先順位（CLI 引数 > settings.json の proxy > 環境変数 HTTPS_PROXY/HTTP_PROXY）と、
// 決まったプロキシを undici のグローバルディスパッチャー（Node.js 組み込み fetch が使う HTTP 送信の仕組み）に
// 設定することを検証する。
describe('resolveProxy', () => {
  it('prefers the CLI proxy over settings and environment proxies', async () => {
    process.env['HTTPS_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy(
      'http://cli.example.com:8080',
      'http://settings.example.com:8080',
    );

    expect(proxy).toBe('http://cli.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://cli.example.com:8080',
      httpsProxy: 'http://cli.example.com:8080',
    });
    expect(mockSetGlobalDispatcher).toHaveBeenCalledWith({
      proxyUrl: 'http://cli.example.com:8080',
    });
  });

  it('prefers settings.proxy over environment proxies', async () => {
    process.env['HTTPS_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy(
      undefined,
      'http://settings.example.com:8080',
    );

    expect(proxy).toBe('http://settings.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://settings.example.com:8080',
      httpsProxy: 'http://settings.example.com:8080',
    });
  });

  it('falls back to proxy environment variables', async () => {
    process.env['HTTP_PROXY'] = 'http://env.example.com:8080';

    const proxy = await resolveProxy();

    expect(proxy).toBe('http://env.example.com:8080');
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: 'http://env.example.com:8080',
      httpsProxy: 'http://env.example.com:8080',
    });
  });
});

// 【補足】拡張機能が提供するチャネルのエントリーファイルを動的 import するための指定子が、
// 空白を含むパスでも正しくエンコードされた file:// URL になることを検証する
// （ESM の import() は Windows のドライブ文字付きパス等を直接受け付けないため URL にする）。
describe('resolveExtensionChannelEntrySpecifier', () => {
  it('returns a file URL for extension channel entry paths', () => {
    const extensionPath = join('/tmp', 'qwen extension');
    const entry = join('dist', 'channel.js');

    expect(resolveExtensionChannelEntrySpecifier(extensionPath, entry)).toBe(
      pathToFileURL(join(extensionPath, entry)).href,
    );
  });
});

// 【補足】コマンド本体（handler）の起動・シャットダウン・クラッシュ復旧の振る舞いを検証する。
// 多くのテストは次の手法を使う:
//   - process.on を spyOn して登録されたシグナルハンドラー（SIGINT/SIGTERM）を取り出し、テストから直接呼ぶ
//   - 解決を外から制御できる Promise（releaseDrain 等で resolve する）で、排出（drain）完了のタイミングを操作する
//   - invocationCallOrder でモック呼び出しの順序を比較する
describe('startCommand.handler', () => {
  // 【補足】connect が終わらない（永遠に保留の Promise）うちに SIGINT が来ても、シャットダウン処理が既に登録されていて、
  // disconnect → waitForDisconnect（排出待ち）→ ブリッジ停止 → exit(0) の順で終わることを検証する。
  // PID ファイルはまだ書かれていないので、書き込み・削除どちらも行われない。
  // 接続待ちの最中に Ctrl+C しても終了できることが目的。
  it('installs single-channel shutdown before connect finishes', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const connect = new Promise<void>(() => {});
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn(() => connect),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(channel.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(channel.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
        channel.waitForDisconnect.mock.invocationCallOrder[0]!,
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await closing;

      expect(mockIgnoreBrokenPipe).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '\n[Channel] Shutting down...',
      );
      expect(mockWriteServiceInfo).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】シャットダウン中に connect が失敗（reject）しても、起動処理（handler の Promise）は
  // 排出が終わるまで完了せず、ブリッジ停止も排出後に 1 回だけ行われることを検証する。
  // 接続失敗の後始末とシグナルによるシャットダウンが二重に走らないことの確認。
  it('keeps single-channel startup pending until signal shutdown drains', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let rejectConnect!: (error: Error) => void;
    const connect = new Promise<void>((_resolve, reject) => {
      rejectConnect = reject;
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn(() => connect),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      let settled = false;
      const starting = invokeStartHandler({ name: 'telegram' }).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(channel.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      rejectConnect(new Error('connection cancelled'));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(settled).toBe(false);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      releaseDrain();
      await Promise.all([closing, starting]);

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(settled).toBe(true);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】チャネルの排出が永遠に終わらなくても、CHANNEL_DISCONNECT_DRAIN_MS（上限時間）が過ぎたら警告を出して
  // シャットダウンを続行する（ブリッジ停止・ルーター消去・PID ファイル削除・exit(0)）ことを検証する。
  // vi.useFakeTimers で時間を偽装し、上限の 1ms 前ではまだ止まらないことも確認する。
  it('bounds standalone shutdown when a channel drain never settles', async () => {
    vi.useFakeTimers();
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => new Promise<void>(() => undefined)),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.advanceTimersByTimeAsync(CHANNEL_DISCONNECT_DRAIN_MS - 1);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await closing;

      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        `[Channel] disconnect drain exceeded ${CHANNEL_DISCONNECT_DRAIN_MS}ms; continuing shutdown.`,
      );
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(mockRouterClearAll).toHaveBeenCalledOnce();
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】全チャネル起動で、1 つ目は接続済み・2 つ目は接続中のときに SIGTERM が来た場合、
  // 両方を disconnect し、両方の排出が終わるまで（片方だけ終わってもまだ）ブリッジを止めないことを検証する。
  it('installs start-all shutdown while a later channel is connecting', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseSecondDrain!: () => void;
    const secondDrain = new Promise<void>((resolve) => {
      releaseSecondDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn(() => new Promise<void>(() => {})),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => secondDrain),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({});
      await vi.waitFor(() => expect(second.connect).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(second.waitForDisconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockBridgeStop).not.toHaveBeenCalled();
      releaseSecondDrain();
      await closing;

      expect(mockIgnoreBrokenPipe).toHaveBeenCalledOnce();
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '\n[Channel] Shutting down...',
      );
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '[Channel] "first" disconnected.',
      );
      expect(mockWriteStdoutLineSafe).toHaveBeenCalledWith(
        '[Channel] "second" disconnected.',
      );
      expect(mockWriteServiceInfo).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】接続に失敗した単一チャネルでも、排出完了を待ってからブリッジ停止・exit(1) することを検証する。
  // 待たずに終了すると、チャネルの後始末（送信中のメッセージ等）が途中で打ち切られる。
  it('waits for a failed single-channel connection to drain before exiting', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('connect failed')),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  // 【補足】全チャネル起動で全チャネルの接続に失敗した場合も、すべてを disconnect し、排出を待ってから exit(1) することを検証する。
  it('waits for failed start-all connections to drain before exiting', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('first failed')),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('second failed')),
      disconnect: vi.fn(),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({});
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      exitSpy.mockRestore();
    }
  });

  // 【補足】稼働中（PID ファイル書き込み済み）の単一チャネルで SIGINT を受けた場合、排出完了を待ってから
  // ブリッジ停止・PID ファイル削除・exit(0) することを検証する。
  // 排出待ちの間にもう一度 SIGINT が来たら（Ctrl+C の 2 回押し）、即座に exit(1) で強制終了することも確認する。
  it('waits for a single channel to drain before exiting on shutdown', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const waitForDisconnect = vi.fn(() => drain);
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(
          processOnSpy.mock.calls.some(([event]) => event === 'SIGINT'),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGINT',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() => expect(waitForDisconnect).toHaveBeenCalled());
      void shutdown!();
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockBridgeStop).not.toHaveBeenCalled();

      releaseDrain();
      await closing;

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】稼働中の全チャネル起動で SIGTERM を受けた場合、すべてのチャネルの排出が終わるまで
  // ブリッジ停止も PID ファイル削除もしないことを検証する。
  it('waits for every channel to drain before start-all exits', async () => {
    const configuredChannels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels: configuredChannels },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseSecondDrain!: () => void;
    const secondDrain = new Promise<void>((resolve) => {
      releaseSecondDrain = resolve;
    });
    const first = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    const second = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => secondDrain),
    };
    mockCreateChannel.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    try {
      void invokeStartHandler({});
      await vi.waitFor(() =>
        expect(
          processOnSpy.mock.calls.some(([event]) => event === 'SIGTERM'),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(first.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
      expect(second.waitForDisconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      releaseSecondDrain();
      await closing;

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(mockRemoveServiceInfo).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】PID ファイルが qwen serve 管理（owner: 'serve'）を示す場合、二重起動を避けるため
  // ブリッジを起動せずにエラー終了することを検証する。
  it('refuses to start when channels are managed by qwen serve', async () => {
    mockReadServiceInfo.mockReturnValue({
      owner: 'serve',
      pid: 1234,
      servePid: 1234,
      workerPid: 5678,
      startedAt: '2026-01-01T00:00:00.000Z',
      channels: ['telegram'],
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('managed by qwen serve'),
    );
    expect(mockBridgeStart).not.toHaveBeenCalled();
  });

  // 【補足】名前付きセッション（multiSession）はデーモン管理のチャネル専用機能なので、
  // 単独起動（単一チャネル）で有効になっていればブリッジ作成前にエラー終了することを検証する。
  it('rejects named sessions in standalone single-channel mode', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      multiSession: true,
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('only for daemon-managed Channels'),
    );
    expect(mockAcpBridge).not.toHaveBeenCalled();
  });

  // 【補足】上と同じ検証を全チャネル起動の経路で行う。
  it('rejects named sessions in standalone all-channel mode', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      multiSession: true,
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('only for daemon-managed Channels'),
    );
    expect(mockAcpBridge).not.toHaveBeenCalled();
  });

  // 【補足】CLI 引数でプロキシを指定しない場合、環境変数より settings.json の proxy が使われ、チャネル作成時の
  // オプションにも渡ることを検証する。あわせて次の点も確認する:
  //   - general.language が 'auto' で LANG=zh_CN.UTF-8 なら表示言語（displayLanguage）が 'zh' になる
  //   - 定期実行（loop）を操作する loopController が各メソッド付きで渡され、createForTarget が
  //     ChannelLoopStore.createForTarget にそのまま委譲される
  it('loads settings.merged.proxy when no CLI proxy is provided', async () => {
    const settingsProxy = 'http://settings.example.com:8080';
    const envProxy = 'http://env.example.com:8080';
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({
      merged: {
        channels,
        proxy: settingsProxy,
        general: { language: 'auto' },
      },
    });
    vi.stubEnv('QWEN_CODE_LANG', '');
    vi.stubEnv('LANG', 'zh_CN.UTF-8');
    process.env['HTTPS_PROXY'] = envProxy;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockLoadSettings).toHaveBeenCalledWith(process.cwd());
    expect(mockEnvHttpProxyAgent).toHaveBeenCalledWith({
      httpProxy: settingsProxy,
      httpsProxy: settingsProxy,
    });
    expect(mockEnvHttpProxyAgent).not.toHaveBeenCalledWith({
      httpProxy: envProxy,
      httpsProxy: envProxy,
    });
    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        proxy: settingsProxy,
        displayLanguage: 'zh',
        loopController: expect.objectContaining({
          create: expect.any(Function),
          createForTarget: expect.any(Function),
          listForTarget: expect.any(Function),
          disable: expect.any(Function),
          validateCron: expect.any(Function),
          nextFireTime: expect.any(Function),
        }),
      }),
    );

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    const input = {
      channelName: 'telegram',
      target: {
        channelName: 'telegram',
        senderId: 'alice',
        chatId: 'chat-1',
        isGroup: false,
      },
      cwd: '/tmp/qwen-channel-test',
      cron: '0 9 * * *',
      prompt: 'post summary',
      recurring: true,
      createdBy: 'Alice',
    };
    expect(options?.loopController?.createForTarget).toBeDefined();
    await options!.loopController!.createForTarget!(input, 3);
    expect(mockChannelLoopStoreCreateForTarget).toHaveBeenCalledWith(input, 3);
  });

  // 【補足】general.language が 'Chinese' のとき、チャネルのロケール（locale）が 'zh' で渡ることを検証する。
  it('passes the default Chinese language to the channel', async () => {
    mockLoadSettings.mockReturnValue({
      merged: {
        channels: { telegram: { type: 'telegram' } },
        general: { language: 'Chinese' },
      },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({ locale: 'zh' }),
    );
  });

  // 【補足】単一チャネルの設定解析で、'$BOT_TOKEN' のような環境変数参照を展開するモード
  // （resolveEnvVars: 'available'）が指定されることを検証する。
  it('uses available env-var resolution for single-channel config', async () => {
    const channels = { telegram: { type: 'telegram', token: '$BOT_TOKEN' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockParseChannelConfig).toHaveBeenCalledWith(
      'telegram',
      channels.telegram,
      process.cwd(),
      { resolveEnvVars: 'available' },
    );
  });

  // 【補足】loopController.validateCron が、構文上は正しくても決して実行されない cron 式（2 月 31 日）を
  // 拒否することを検証する（次回実行時刻を計算できないものは登録させない）。
  it('rejects cron expressions that cannot fire', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    expect(() => options?.loopController?.validateCron('0 0 31 2 *')).toThrow();
  });

  // 【補足】以下 3 件は、定期実行が無効（環境変数 QWEN_CODE_DISABLE_CRON=1、または settings の experimental.cron: false）
  // の場合に、チャネルへ loopController を渡さず、ループの保存先（ChannelLoopStore）もスケジューラーも作らないことを、
  // 単一チャネル・全チャネル・設定による無効化のそれぞれで検証する。
  it('does not expose channel loops when cron is disabled', async () => {
    const channels = { telegram: { type: 'telegram' } };
    process.env['QWEN_CODE_DISABLE_CRON'] = '1';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
      delete process.env['QWEN_CODE_DISABLE_CRON'];
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    expect(options?.loopController).toBeUndefined();
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  it('does not expose channel loops when starting all channels with cron disabled', async () => {
    const channels = {
      telegram: { type: 'telegram' },
      feishu: { type: 'feishu' },
    };
    process.env['QWEN_CODE_DISABLE_CRON'] = '1';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
      delete process.env['QWEN_CODE_DISABLE_CRON'];
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    for (const call of mockCreateChannel.mock.calls) {
      const options = call[3] as ChannelBaseOptions;
      expect(options.loopController).toBeUndefined();
    }
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  it('does not expose channel loops when cron is disabled in settings', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({
      merged: { channels, experimental: { cron: false } },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const options = mockCreateChannel.mock.calls[0]?.[3] as
      | ChannelBaseOptions
      | undefined;
    expect(options?.loopController).toBeUndefined();
    expect(mockChannelLoopStore).not.toHaveBeenCalled();
    expect(mockChannelLoopScheduler).not.toHaveBeenCalled();
  });

  // 【補足】PID ファイル作成で競合（EEXIST = 別の起動が先に書いた）した場合の後始末を検証する:
  //   1. まずシグナルハンドラー（SIGINT/SIGTERM）を外す（process.off）。排出待ちより先に外すことも確認する
  //   2. チャネルを disconnect し、排出完了を待ってからブリッジ停止・ルーター消去
  //   3. 「started concurrently（並行起動された）」を表示して exit(1)
  it('cleans up a single channel when pidfile creation races', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const processOffSpy = vi.spyOn(process, 'off');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      const starting = invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      expect(processOffSpy).toHaveBeenCalledWith(
        'SIGINT',
        expect.any(Function),
      );
      expect(processOffSpy).toHaveBeenCalledWith(
        'SIGTERM',
        expect.any(Function),
      );
      expect(processOffSpy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        channel.waitForDisconnect.mock.invocationCallOrder[0]!,
      );
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      releaseDrain();
      await expect(starting).rejects.toThrow('process.exit: 1');
    } finally {
      processOnSpy.mockRestore();
      processOffSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(mockWriteServiceInfo).toHaveBeenCalledWith(['telegram']);
    expect(channel.disconnect).toHaveBeenCalled();
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  // 【補足】PID ファイルが検証できない記録（code: channel_service_conflict）で書き込めない場合は、
  // 並行起動の定型文ではなくエラー本文（復旧手順を含む）を表示し、チャネルも切断することを検証する。
  it('reports an unverifiable pidfile instead of a concurrent start', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = Object.assign(
      new Error(
        'Channel service pidfile /home/u/.qwen/channels/service.pid holds a record this machine cannot verify.',
      ),
      { code: 'channel_service_conflict' },
    );
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockChannelDisconnect).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(`Error: ${err.message}`);
  });

  // 【補足】後始末の各段階（disconnect・waitForDisconnect・ブリッジ停止）がそれぞれ例外を投げても、
  // 途中で止まらずに残りの段階（ルーター消去・エラー表示）まで実行されることを検証する。
  it('continues pidfile race cleanup when teardown steps throw', async () => {
    const channels = { telegram: { type: 'telegram' } };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockChannelDisconnect.mockImplementationOnce(() => {
      throw new Error('disconnect boom');
    });
    const waitForDisconnect = vi.fn(() => {
      throw new Error('drain boom');
    });
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    mockBridgeStop.mockImplementationOnce(() => {
      throw new Error('stop boom');
    });
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockChannelDisconnect).toHaveBeenCalled();
    expect(waitForDisconnect).toHaveBeenCalled();
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  // 【補足】SIGTERM によるシャットダウンが、チャネルの非同期な後始末（waitForDisconnect の Promise）の完了を
  // 待ってから exit(0) することを検証する。setImmediate で実際のイベントループを 1 周させても exit が呼ばれないことで、
  // 「待たずに終了する」回帰を検出する。
  it('waits for asynchronous channel cleanup before standalone exit', async () => {
    const channels = { telegram: { type: 'telegram' } };
    let finishDisconnect!: () => void;
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    // The drain contract lives on waitForDisconnect: disconnectChannels
    // discards the disconnect() return value and awaits only this hook, so
    // the pending promise must hang off it for the test to detect a
    // regression that exits before the drain settles.
    // 排出完了を待つ取り決めがあるのは waitForDisconnect。
    // disconnectChannels は disconnect() の戻り値を捨ててこのフックだけを待つので、排出前の終了を検出するには保留中の Promise をこのフックから返す必要がある。
    const waitForDisconnect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDisconnect = resolve;
        }),
    );
    mockCreateChannel.mockReturnValueOnce({
      ...mockChannel,
      waitForDisconnect,
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const shutdown = processOnSpy.mock.calls.find(
        ([eventName]) => eventName === 'SIGTERM',
      )?.[1] as (() => void | Promise<void>) | undefined;
      expect(shutdown).toBeDefined();

      const shuttingDown = Promise.resolve(shutdown!());
      await vi.waitFor(() => expect(mockChannelDisconnect).toHaveBeenCalled());
      await vi.waitFor(() => expect(waitForDisconnect).toHaveBeenCalled());
      // Let a real macrotask elapse: if shutdown did not await the drain,
      // exit(0) would have fired by now.
      // 実際のマクロタスクを一度通す。
      // シャットダウンが排出完了を待っていなければ、この時点で exit(0) が呼ばれている。
      await new Promise((resolve) => setImmediate(resolve));
      expect(exitSpy).not.toHaveBeenCalled();

      finishDisconnect();
      await shuttingDown;

      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // 【補足】全チャネル起動で PID ファイル作成が競合した場合、接続済みの全チャネル（2 つ）を切断し、
  // ブリッジ停止・ルーター消去・並行起動のエラー表示を行うことを検証する。
  it('cleans up all connected channels when pidfile creation races', async () => {
    const channels = {
      telegram: { type: 'telegram' },
      feishu: { type: 'feishu' },
    };
    const err = new Error('EEXIST') as NodeJS.ErrnoException;
    err.code = 'EEXIST';
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockChannelConnect.mockResolvedValue(undefined);
    mockWriteServiceInfo.mockImplementationOnce(() => {
      throw err;
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockWriteServiceInfo).toHaveBeenCalledWith(['telegram', 'feishu']);
    expect(mockChannelDisconnect).toHaveBeenCalledTimes(2);
    expect(mockBridgeStop).toHaveBeenCalled();
    expect(mockRouterClearAll).toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('started concurrently'),
    );
  });

  // 【補足】単独起動の初期化順序と受け渡しを検証する:
  //   - AcpBridge は CLI のエントリーパス・作業ディレクトリ・モデルで作られ、start() がチャネル作成より先に呼ばれる
  //   - SessionRouter はブリッジ・cwd・セッションスコープ・保存先パスで作られる
  //   - チャネル設定の承認モード（approvalMode: 'yolo' = ツール実行を自動承認）がルーターに登録される
  //   - createChannel にブリッジとルーターが渡される
  // mock.results[0].value は「モック関数が最初に返した値」（ここでは new で作られたオブジェクト）。
  it('starts a standalone AcpBridge before creating the channel', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockResolvedValue({
      ...mockParsedChannelConfig,
      approvalMode: 'yolo',
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const bridge = mockAcpBridge.mock.results[0]!.value;
    const router = mockSessionRouter.mock.results[0]!.value;
    expect(mockAcpBridge).toHaveBeenCalledWith({
      cliEntryPath: '/tmp/qwen-cli-entry.js',
      cwd: mockParsedChannelConfig.cwd,
      model: mockParsedChannelConfig.model,
    });
    expect(mockBridgeStart.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateChannel.mock.invocationCallOrder[0]!,
    );
    expect(mockSessionRouter).toHaveBeenCalledWith(
      bridge,
      mockParsedChannelConfig.cwd,
      mockParsedChannelConfig.sessionScope,
      expect.any(String),
    );
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'telegram',
      'yolo',
    );
    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      expect.objectContaining({
        ...mockParsedChannelConfig,
        approvalMode: 'yolo',
      }),
      bridge,
      expect.objectContaining({ router }),
    );
  });

  // 【補足】ブリッジの sessionDied イベントで、セッション ID と理由をログ用に無害化（改行のエスケープ・長さ制限）して表示し、
  // ルートが不明ならルーター自身の handleSessionDied でセッションを取り除くことを検証する。
  // 改行入りの ID でログ行を偽造される（ログインジェクション）のを防ぐ意図。
  it('removes router sessions when the bridge reports session death', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const sessionDiedListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'sessionDied',
    )?.[1] as
      | ((event: { sessionId: string; reason?: string }) => void)
      | undefined;
    expect(sessionDiedListener).toBeDefined();

    sessionDiedListener!({
      sessionId: 'dead\nsession',
      reason: 'boom\nreason',
    });

    expect(mockSanitizeLogText).toHaveBeenCalledWith('dead\nsession', 128);
    expect(mockSanitizeLogText).toHaveBeenCalledWith('boom\nreason', 512);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '[Channel] Session dead\\nsession died (boom\\nreason), updating routing state',
    );
    expect(mockRouterHandleSessionDied).toHaveBeenCalledWith('dead\nsession');
    expect(mockChannelOnSessionDied).not.toHaveBeenCalled();
  });

  // 【補足】ブリッジの toolCall イベント（エージェントがツールを実行中、等の通知）が、ルーターで引いたチャネルの
  // dispatchToolCall に渡されることを検証する（onToolCall を直接呼ぶのではない）。
  it('dispatches bridge tool calls to the routed channel', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const toolCallListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'toolCall',
    )?.[1] as
      | ((event: {
          sessionId: string;
          toolCallId: string;
          kind: string;
          title: string;
          status: string;
        }) => void)
      | undefined;
    expect(toolCallListener).toBeDefined();

    const event = {
      sessionId: 's-1',
      toolCallId: 'tool-1',
      kind: 'function',
      title: 'Read file',
      status: 'running',
    };
    mockRouterGetTarget.mockReturnValue({
      channelName: 'telegram',
      senderId: 'alice',
      chatId: 'chat1',
    });

    toolCallListener!(event);

    expect(mockRouterGetTarget).toHaveBeenCalledWith('s-1');
    expect(mockChannelDispatchToolCall).toHaveBeenCalledWith(event);
    expect(mockChannelOnToolCall).not.toHaveBeenCalled();
  });

  // 【補足】セッションのルートが分かっている場合は、ルーターではなく持ち主のチャネルの onSessionDied に通知することを検証する。
  it('dispatches session death to the owning channel when the route is known', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockRouterGetTarget.mockReturnValue({
      channelName: 'telegram',
      senderId: 'alice',
      chatId: 'chat1',
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    const sessionDiedListener = mockBridgeOn.mock.calls.find(
      ([eventName]) => eventName === 'sessionDied',
    )?.[1] as ((event: { sessionId: string }) => void) | undefined;
    expect(sessionDiedListener).toBeDefined();

    sessionDiedListener!({ sessionId: 'dead-session' });

    expect(mockChannelOnSessionDied).toHaveBeenCalledWith('dead-session');
    expect(mockRouterHandleSessionDied).not.toHaveBeenCalled();
  });

  // 【補足】ブリッジが切断（disconnected）されたときのクラッシュ復旧を検証する:
  //   - 待機（偽タイマーで 3 秒進める）後に新しいブリッジを作り、ルーターとチャネルに setBridge で差し替える
  //   - チャネルアダプター自体は再接続しない（connect は 1 回のまま）
  //   - 新しいブリッジへの sessionDied 登録が、セッション復元（restoreSessions）より前に行われる
  //     （復元中に死んだセッションの通知を取りこぼさないため）
  //   - 新しいブリッジの sessionDied でもルーターの後始末が動く
  it('registers session cleanup on the replacement bridge before restoring sessions', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      const restartedBridge = mockAcpBridge.mock.results[1]!.value;
      expect(mockRouterSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(mockChannelSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(mockChannelConnect).toHaveBeenCalledTimes(1);

      const sessionDiedCalls = mockBridgeOn.mock.calls.filter(
        ([eventName]) => eventName === 'sessionDied',
      );
      expect(sessionDiedCalls).toHaveLength(2);
      const restartedSessionDiedListener = sessionDiedCalls[1]![1] as (event: {
        sessionId: string;
      }) => void;
      expect(mockBridgeOn.mock.invocationCallOrder.at(-2)).toBeLessThan(
        mockRouterRestoreSessions.mock.invocationCallOrder[0]!,
      );
      expect(mockChannelConnect.mock.invocationCallOrder[0]).toBeLessThan(
        mockRouterRestoreSessions.mock.invocationCallOrder[0]!,
      );

      restartedSessionDiedListener({ sessionId: 'dead-after-restart' });

      expect(mockRouterHandleSessionDied).toHaveBeenCalledWith(
        'dead-after-restart',
      );
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ブリッジ復旧時にチャネルを切断・再接続せず、定期実行スケジューラーも止めずに「復旧した」印
  // （markBridgeRecovery）だけを付けることを検証する。チャット側の接続を張り直さずに済ませるため。
  it('recovers a standalone bridge without reconnecting the channel adapter', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(mockChannelConnect).toHaveBeenCalledTimes(1);
      expect(mockChannelDisconnect).not.toHaveBeenCalled();
      expect(mockChannelLoopSchedulerMarkRecovery).toHaveBeenCalled();
      expect(mockChannelLoopSchedulerStop).not.toHaveBeenCalled();
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ブリッジ切断を受けたら直ちにチャネルの onBridgeDisconnected を 1 回呼び、一時状態
  // （【推測】処理中の応答や入力中表示など）を片付けさせることを検証する。
  it('clears channel transient state when the standalone bridge disconnects', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      expect(mockChannelOnBridgeDisconnected).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      // Transient cleanup does not preempt crash recovery: the sessions
      // still restore on the replacement bridge.
      // 一時状態の後始末でクラッシュ復旧を妨げない。
      // 置き換えたブリッジでセッションは引き続き復元される。
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】ブリッジ切断の直後にシャットダウンが始まった場合、待機時間が過ぎても新しいブリッジを作らず、
  // セッション復元もしないことを検証する（終了しようとしているのに復旧で新しい子プロセスを起動しないため）。
  it('does not restart the bridge after shutdown begins', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      const closing = shutdown!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );
      await vi.advanceTimersByTimeAsync(3000);

      expect(mockAcpBridge).toHaveBeenCalledOnce();
      expect(mockRouterRestoreSessions).not.toHaveBeenCalled();

      releaseDrain();
      await closing;
      expect(mockBridgeStop).toHaveBeenCalledOnce();
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】新しいブリッジの起動（start）途中でシャットダウンが始まった場合、起動完了後にそのブリッジを停止し、
  // セッション復元・ルーター/チャネルへの差し替え・「Bridge restarted.」表示を行わないことを検証する。
  // mockBridgeStart は 1 回目（初回起動）は即成功、2 回目（復旧時）は外から解決する Promise を返す。
  it('stops a replacement bridge when shutdown begins during restart', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseRestart!: () => void;
    const restarting = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(restarting);
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockAcpBridge).toHaveBeenCalledTimes(2));

      const closing = shutdown!();
      releaseRestart();
      await vi.waitFor(() => expect(mockBridgeStop).toHaveBeenCalledOnce());

      expect(mockRouterRestoreSessions).not.toHaveBeenCalled();
      expect(mockRouterSetBridge).not.toHaveBeenCalled();
      expect(mockChannelSetBridge).not.toHaveBeenCalled();
      expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Bridge restarted.'),
      );

      releaseDrain();
      await closing;
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】新しいブリッジでのセッション復元の途中でシャットダウンが始まった場合も、復元完了後にブリッジを停止し、
  // 「Bridge restarted.」を表示しないことを検証する。
  it('stops a replacement bridge when shutdown begins during session restore', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let releaseRestore!: (value: { failed: number; restored: number }) => void;
    mockRouterRestoreSessions.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseRestore = resolve;
      }),
    );
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledOnce(),
      );

      const closing = shutdown!();
      releaseRestore({ failed: 0, restored: 1 });
      await vi.waitFor(() => expect(mockBridgeStop).toHaveBeenCalledOnce());

      expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Bridge restarted.'),
      );

      releaseDrain();
      await closing;
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】同じブリッジから disconnected が重複して届いても（復旧完了後に古いブリッジから届くものも含め）、
  // 復旧は 1 回だけ（新しいブリッジ 1 個・セッション復元 1 回）に集約されることを検証する。
  it('coalesces duplicate standalone disconnect events into one recovery', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      disconnectedListener!();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(6000);
      disconnectedListener!();

      expect(mockAcpBridge).toHaveBeenCalledTimes(2);
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】一定時間内のクラッシュが上限（start.ts の MAX_CRASH_RESTARTS = 3 回）を超えて復旧を諦める場合の検証:
  //   1. 3 回のクラッシュはそれぞれ復旧する（セッション復元が 1, 2, 3 回と増える）
  //   2. 4 回目で諦め、チャネルを切断して排出を待つ。排出完了まではブリッジ停止・PID ファイル削除・exit をしない
  //   3. その間に SIGTERM が来ても二重に後始末せず（disconnect は 1 回のまま）、最終的に exit(1) する
  it('waits for channel drains before giving up bridge recovery', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn(() => drain),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      vi.useFakeTimers();

      for (let crash = 1; crash <= 3; crash++) {
        const disconnectedListener = mockBridgeOn.mock.calls
          .filter(([eventName]) => eventName === 'disconnected')
          .at(-1)?.[1] as (() => void) | undefined;
        disconnectedListener!();
        await vi.advanceTimersByTimeAsync(3000);
        await vi.waitFor(() =>
          expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(crash),
        );
        await Promise.resolve();
      }

      const disconnectedListener = mockBridgeOn.mock.calls
        .filter(([eventName]) => eventName === 'disconnected')
        .at(-1)?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;
      disconnectedListener!();
      await vi.waitFor(() =>
        expect(channel.waitForDisconnect).toHaveBeenCalled(),
      );

      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(mockBridgeStop).not.toHaveBeenCalled();
      expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      await shutdown!();
      releaseDrain();
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(exitSpy.mock.calls[0]?.[0]).toBe(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】シャットダウン中に新しいブリッジの起動が失敗（reject）した場合、復旧側のエラー処理
  // （「Failed to restart bridge」表示や exit(1)）は動かず、後始末はシャットダウン側が担って exit(0) することを検証する。
  it('lets shutdown own cleanup when a bridge restart rejects', async () => {
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    let rejectRestart!: (error: Error) => void;
    const restarting = new Promise<void>((_resolve, reject) => {
      rejectRestart = reject;
    });
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(restarting);
    const channel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      waitForDisconnect: vi.fn().mockResolvedValue(undefined),
    };
    mockCreateChannel.mockReturnValueOnce(channel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await vi.waitFor(() => expect(mockWriteServiceInfo).toHaveBeenCalled());
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      const shutdown = processOnSpy.mock.calls.find(
        ([event]) => event === 'SIGTERM',
      )?.[1] as (() => Promise<void>) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockAcpBridge).toHaveBeenCalledTimes(2));

      const closing = shutdown!();
      rejectRestart(new Error('restore failed'));
      await closing;
      await Promise.resolve();

      expect(exitSpy.mock.calls[0]?.[0]).toBe(0);
      expect(channel.disconnect).toHaveBeenCalledOnce();
      expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
        expect.stringContaining('[Channel] Failed to restart bridge:'),
      );
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】準備完了ゲート（bridgeRecovery が返す Promise。チャネルはこれを待ってからプロンプトを送る）の検証:
  //   1. 1 回目の復旧でセッション復元中に、新しいブリッジも切断された（disconnected が 2 回重複）
  //   2. 1 回目の復元完了後もゲートは閉じたままで、2 回目の復旧（3 個目のブリッジ）に進む（重複は 1 回に集約）
  //   3. 2 回目の復元が終わって初めてゲートが開く
  // 復旧途中のブリッジにメッセージを送ってしまうのを防ぐための仕組み。
  it('keeps the readiness gate blocked and coalesces replacement disconnects', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    let resolveFirstRestore:
      | ((value: { failed: number; restored: number }) => void)
      | undefined;
    let resolveSecondRestore:
      | ((value: { failed: number; restored: number }) => void)
      | undefined;
    mockRouterRestoreSessions
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRestore = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondRestore = resolve;
          }),
      );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const options = mockCreateChannel.mock.calls[0]?.[3] as
        | ChannelBaseOptions
        | undefined;
      const firstDisconnect = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;
      expect(firstDisconnect).toBeDefined();

      vi.useFakeTimers();
      firstDisconnect!();
      const recoveryGate = options?.bridgeRecovery?.();
      let gateReleased = false;
      void recoveryGate?.then(() => {
        gateReleased = true;
      });
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1),
      );

      const disconnectListeners = mockBridgeOn.mock.calls.filter(
        ([eventName]) => eventName === 'disconnected',
      );
      expect(disconnectListeners).toHaveLength(2);
      const replacementDisconnect = disconnectListeners[1]![1] as () => void;
      replacementDisconnect();
      replacementDisconnect();

      resolveFirstRestore!({ failed: 0, restored: 0 });
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() =>
        expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(2),
      );

      expect(gateReleased).toBe(false);
      expect(mockAcpBridge).toHaveBeenCalledTimes(3);

      resolveSecondRestore!({ failed: 0, restored: 0 });
      await vi.waitFor(() => expect(gateReleased).toBe(true));

      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(2);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】復旧で新しいブリッジの起動に失敗した場合（さらにチャネル切断も例外を投げる場合でも）、
  // ルーター消去・PID ファイル削除を行って exit(1) することを検証する。
  it('cleans up standalone service state when replacement startup fails', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockBridgeStart
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('replacement failed'));
    mockChannelDisconnect.mockImplementationOnce(() => {
      throw new Error('disconnect failed');
    });
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockRouterClearAll).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】新しいブリッジは起動したがセッション復元に失敗した場合、その新しいブリッジを停止し
  // （子プロセスを残さない）、PID ファイルを削除して exit(1) することを検証する。
  it('stops the replacement bridge when session restore fails', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockRouterRestoreSessions.mockRejectedValueOnce(
      new Error('restore failed'),
    );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStart).toHaveBeenCalledTimes(2);
      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】セッション復元が応答しないまま止まった場合、BRIDGE_SESSION_RESTORE_TIMEOUT_MS（60 秒）で
  // タイムアウトとして扱い、「Session restore timed out」を表示し、ブリッジ停止・exit(1) することを検証する。
  it('times out a wedged session restore and stops the replacement bridge', async () => {
    mockChannelConnect.mockResolvedValue(undefined);
    mockRouterRestoreSessions.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const channels = { telegram: { type: 'telegram' } };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);
    const exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    try {
      void invokeStartHandler({ name: 'telegram' });
      await new Promise((resolve) => setImmediate(resolve));
      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => void) | undefined;

      vi.useFakeTimers();
      disconnectedListener!();
      await vi.advanceTimersByTimeAsync(
        3000 + BRIDGE_SESSION_RESTORE_TIMEOUT_MS,
      );
      await vi.waitFor(() => expect(mockRemoveServiceInfo).toHaveBeenCalled());

      expect(mockBridgeStop).toHaveBeenCalledOnce();
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('Session restore timed out'),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      processOnSpy.mockRestore();
      exitSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】全チャネル起動では、ブリッジとルーターをそれぞれ 1 個だけ作って全チャネルで共有することを検証する。
  // 共有ブリッジの cwd はプロセスの作業ディレクトリ、ルーターの既定スコープは 'user' で、
  // チャネルごとのセッションスコープ・承認モードは setChannelScope / setChannelApprovalMode で個別に登録される。
  // 各チャネルは自分の cwd を設定に持ち、ロケール 'zh' と共有ルーターを受け取る。
  it('starts all channels with one shared bridge and router', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels, general: { language: 'Chinese' } },
    });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: name === 'first' ? 'thread' : 'single',
      approvalMode: name === 'first' ? 'yolo' : 'default',
    }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    const bridge = mockAcpBridge.mock.results[0]!.value;
    const router = mockSessionRouter.mock.results[0]!.value;
    expect(mockAcpBridge).toHaveBeenCalledTimes(1);
    expect(mockAcpBridge).toHaveBeenCalledWith({
      cliEntryPath: '/tmp/qwen-cli-entry.js',
      cwd: process.cwd(),
      model: 'shared-model',
    });
    expect(mockSessionRouter).toHaveBeenCalledWith(
      bridge,
      process.cwd(),
      'user',
      expect.any(String),
    );
    expect(mockRouterSetChannelScope).toHaveBeenCalledWith('first', 'thread');
    expect(mockRouterSetChannelScope).toHaveBeenCalledWith('second', 'single');
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'first',
      'yolo',
    );
    expect(mockRouterSetChannelApprovalMode).toHaveBeenCalledWith(
      'second',
      'default',
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      1,
      'first',
      expect.objectContaining({ cwd: '/tmp/first' }),
      bridge,
      expect.objectContaining({ locale: 'zh', router }),
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      2,
      'second',
      expect.objectContaining({ cwd: '/tmp/second' }),
      bridge,
      expect.objectContaining({ locale: 'zh', router }),
    );
  });

  // 【補足】全チャネル起動でも、環境（LANG=zh_CN.UTF-8）から決まった表示言語 'zh' が全チャネルに渡ることを検証する。
  it('passes the display language to every channel when starting all', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    mockLoadSettings.mockReturnValue({
      merged: { channels, general: { language: 'auto' } },
    });
    vi.stubEnv('QWEN_CODE_LANG', '');
    vi.stubEnv('LANG', 'zh_CN.UTF-8');
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
    }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    for (const call of mockCreateChannel.mock.calls) {
      expect(call[3]).toEqual(
        expect.objectContaining({ displayLanguage: 'zh' }),
      );
    }
  });

  // 【補足】チャネルメモリー（チャネル単位で覚えておく情報）の読み書き関数一式、記憶操作の意図分類器
  // （memoryIntentClassifier）、想起の計測フック（channelMemoryRecallObserver）が、コアの実装のまま
  // チャネルに渡されることを検証する（単一チャネル起動）。
  it('passes channel memory callbacks when starting a named channel', async () => {
    mockLoadSettings.mockReturnValue({
      merged: { channels: { telegram: { type: 'telegram' } } },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({ name: 'telegram' })).rejects.toThrow(
        'process.exit: 1',
      );
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledWith(
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
        memoryIntentClassifier: expect.objectContaining({
          classifyChannelMemoryIntent: expect.any(Function),
        }),
        channelMemoryRecallObserver: mockRecordChannelMemoryRecallMetrics,
      }),
    );
  });

  // 【補足】上と同じ検証を全チャネル起動の経路で行い、すべてのチャネルにメモリー関数が渡ることを確認する。
  it('passes channel memory callbacks when starting all channels', async () => {
    mockLoadSettings.mockReturnValue({
      merged: {
        channels: {
          discord: { type: 'telegram' },
          telegram: { type: 'telegram' },
        },
      },
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    try {
      await expect(invokeStartHandler({})).rejects.toThrow('process.exit: 1');
    } finally {
      exitSpy.mockRestore();
    }

    expect(mockCreateChannel).toHaveBeenCalledTimes(2);
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      1,
      'discord',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
        memoryIntentClassifier: expect.objectContaining({
          classifyChannelMemoryIntent: expect.any(Function),
        }),
        channelMemoryRecallObserver: mockRecordChannelMemoryRecallMetrics,
      }),
    );
    expect(mockCreateChannel).toHaveBeenNthCalledWith(
      2,
      'telegram',
      mockParsedChannelConfig,
      expect.any(Object),
      expect.objectContaining({
        channelMemory: {
          readChannelMemory: mockReadChannelMemory,
          getChannelMemoryRevision: mockGetChannelMemoryRevision,
          listChannelMemoryEntries: mockListChannelMemoryEntries,
          addChannelMemoryEntries: mockAddChannelMemoryEntries,
          updateChannelMemoryEntry: mockUpdateChannelMemoryEntry,
          removeChannelMemoryEntries: mockRemoveChannelMemoryEntries,
          clearChannelMemory: mockClearChannelMemory,
        },
      }),
    );
  });

  // 【補足】全チャネル起動で一部のチャネル（first）の接続に失敗した場合、定期実行スケジューラーには
  // 接続できたチャネル（second）だけを渡すことを検証する。スケジューラーの start で例外を投げて起動をそこで打ち切っている。
  it('starts the scheduler with connected channels only', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      ...mockChannel,
      connect: vi.fn().mockRejectedValue(new Error('first down')),
    };
    const secondChannel = {
      ...mockChannel,
      connect: vi.fn().mockResolvedValue(undefined),
    };
    mockCreateChannel.mockImplementation((name: string) =>
      name === 'first' ? firstChannel : secondChannel,
    );
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
    }));
    mockChannelLoopSchedulerStart.mockImplementationOnce(() => {
      throw new Error('stop after scheduler setup');
    });
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      await expect(invokeStartHandler({})).rejects.toThrow(
        'stop after scheduler setup',
      );
    } finally {
      processOnSpy.mockRestore();
    }

    const schedulerOptions = mockChannelLoopScheduler.mock.calls[0]?.[0] as
      | { channels: Map<string, unknown> }
      | undefined;
    expect([...schedulerOptions!.channels.keys()]).toEqual(['second']);
    expect(mockChannelLoopSchedulerStart).toHaveBeenCalledOnce();
  });
  // 【補足】共有ブリッジがクラッシュしたとき、新しいブリッジを全チャネルとルーターに setBridge で差し替え、
  // toolCall / sessionDied のイベント登録を新しいブリッジにも行い、その後にセッション復元を 1 回行うことを検証する。
  // （テスト名の「restart all channels」はチャネルの再接続ではなく、全チャネルのブリッジ差し替えを指す。）
  it('restarts all channels on shared bridge crash before restoring sessions', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      const restartedBridge = mockAcpBridge.mock.results[1]!.value;
      expect(mockRouterSetBridge).toHaveBeenCalledWith(restartedBridge);
      expect(firstChannel.setBridge).toHaveBeenCalledWith(restartedBridge);
      expect(secondChannel.setBridge).toHaveBeenCalledWith(restartedBridge);
      expect(
        mockBridgeOn.mock.calls.filter(
          ([eventName]) => eventName === 'toolCall',
        ),
      ).toHaveLength(2);
      expect(
        mockBridgeOn.mock.calls.filter(
          ([eventName]) => eventName === 'sessionDied',
        ),
      ).toHaveLength(2);
      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
  // 【補足】共有ブリッジの復旧でも、各チャネルを切断・再接続せず、定期実行スケジューラーも止めないことを検証する。
  it('recovers a shared bridge without reconnecting channel adapters', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(firstChannel.connect).toHaveBeenCalledTimes(1);
      expect(secondChannel.connect).toHaveBeenCalledTimes(1);
      expect(firstChannel.disconnect).not.toHaveBeenCalled();
      expect(secondChannel.disconnect).not.toHaveBeenCalled();
      expect(mockChannelLoopSchedulerStop).not.toHaveBeenCalled();
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】共有ブリッジが切断されたら、全チャネルの onBridgeDisconnected を呼んで一時状態を片付けさせることを検証する。
  it('clears every channel transient state when the shared bridge disconnects', async () => {
    const channels = {
      first: { type: 'telegram' },
      second: { type: 'telegram' },
    };
    const firstChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    const secondChannel = {
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      onSessionDied: vi.fn(),
      onToolCall: vi.fn(),
      onBridgeDisconnected: vi.fn(),
      setBridge: vi.fn(),
    };
    mockLoadSettings.mockReturnValue({ merged: { channels } });
    mockParseChannelConfig.mockImplementation(async (name: string) => ({
      ...mockParsedChannelConfig,
      cwd: `/tmp/${name}`,
      model: 'shared-model',
      sessionScope: 'user',
    }));
    mockCreateChannel
      .mockReturnValueOnce(firstChannel)
      .mockReturnValueOnce(secondChannel);
    const processOnSpy = vi
      .spyOn(process, 'on')
      .mockImplementation(() => process);

    try {
      void invokeStartHandler({});
      await new Promise((resolve) => setImmediate(resolve));

      const disconnectedListener = mockBridgeOn.mock.calls.find(
        ([eventName]) => eventName === 'disconnected',
      )?.[1] as (() => Promise<void>) | undefined;
      expect(disconnectedListener).toBeDefined();

      vi.useFakeTimers();
      const restart = disconnectedListener!();
      expect(firstChannel.onBridgeDisconnected).toHaveBeenCalledOnce();
      expect(secondChannel.onBridgeDisconnected).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(3000);
      await restart;

      expect(mockRouterRestoreSessions).toHaveBeenCalledTimes(1);
    } finally {
      processOnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
