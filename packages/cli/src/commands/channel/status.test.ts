import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: status.ts の `qwen channel status` コマンドのテスト。
// このコマンドには 2 つの動き方がある:
//   1. ローカル: PID ファイル（readServiceInfo）を読み、チャネルサービスの所有者（単独起動 / qwen serve 管理）と
//      PID、チャネルごとのセッション数（routes.json / sessions.json の件数）を表示する
//   2. リモート: --daemon-url 指定時は PID ファイルを見ず、SDK の DaemonClient でデーモンの状態を問い合わせて表示する
// PID ファイル・ファイルシステム・SDK・出力ヘルパーをすべてモックにして検証する。

// 【補足】vi.mock の工場関数から参照するモック関数は vi.hoisted で先に用意する。
const mockReadServiceInfo = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockGetChannelWorkerControl = vi.hoisted(() => vi.fn());
const mockDaemonClient = vi.hoisted(() =>
  vi.fn(() => ({ getChannelWorkerControl: mockGetChannelWorkerControl })),
);

vi.mock('@qwen-code/sdk/daemon', () => ({ DaemonClient: mockDaemonClient }));

const mockExistsSync = vi.hoisted(() => vi.fn((_target: unknown) => false));
const mockReadFileSync = vi.hoisted(() => vi.fn());
const mockReaddirSync = vi.hoisted(() => vi.fn());

// 【補足】node:fs は本物を基にして、existsSync / readFileSync / readdirSync だけをモックに差し替える。
// `import fs from 'node:fs'`（default import）と `import { existsSync } from 'node:fs'`（名前付き import）の
// どちらで使われても差し替わるよう、default にも同じモックを入れている。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: mockExistsSync,
    readFileSync: mockReadFileSync,
    readdirSync: mockReaddirSync,
    default: {
      ...actual,
      existsSync: mockExistsSync,
      readFileSync: mockReadFileSync,
      readdirSync: mockReaddirSync,
    },
  };
});

vi.mock('./pidfile.js', () => ({
  readServiceInfo: mockReadServiceInfo,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

import { statusCommand } from './status.js';

// 【補足】yargs のパースを通さず handler を直接呼ぶヘルパー。
async function invokeStatus(argv: Record<string, unknown> = {}): Promise<void> {
  const handler = statusCommand.handler;
  if (!handler) throw new Error('status handler missing');
  await handler({ _: [], $0: 'qwen', ...argv } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('statusCommand', () => {
  // 【補足】PID ファイルの owner が 'serve'（qwen serve デーモンがチャネルワーカーを管理）なら、
  // デーモンの PID とワーカーの PID を表示することを検証する。
  // process.exit は例外に置き換え、`rejects.toThrow('process.exit: 0')` で正常終了（コード 0）を確認する。
  it('shows serve ownership for daemon-managed channel workers', async () => {
    mockReadServiceInfo.mockReturnValue({
      owner: 'serve',
      pid: 1234,
      servePid: 1234,
      workerPid: 5678,
      startedAt: new Date().toISOString(),
      channels: ['telegram'],
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Channel service: managed by qwen serve (PID 1234)',
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith('Worker PID:      5678');
  });

  // 【補足】serve 管理でもワーカーが動いていない（workerPid が無い）場合は Worker PID 行を出さないことを検証する。
  it('omits worker pid when serve-owned metadata has no live worker', async () => {
    mockReadServiceInfo.mockReturnValue({
      owner: 'serve',
      pid: 1234,
      servePid: 1234,
      startedAt: new Date().toISOString(),
      channels: ['telegram'],
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${String(code)}`);
    });

    await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Channel service: managed by qwen serve (PID 1234)',
    );
    expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Worker PID:'),
    );
  });

  // 【補足】リモートモード: --daemon-url / --token / --timeout がそのまま SDK に渡り、PID ファイルは読まないこと、
  // デーモンが返した状態（enabled 等）と起動失敗（startupFailures）が整形されて標準出力に出ることを検証する。
  it('reads remote daemon manager state without consulting the pidfile', async () => {
    mockGetChannelWorkerControl.mockResolvedValueOnce({
      enabled: true,
      transition: 'idle',
      selection: { mode: 'names', names: ['telegram'] },
      workers: [
        {
          workspaceCwd: '/work',
          state: 'running',
          channels: ['telegram'],
          pid: 42,
          startupFailures: [
            {
              channel: 'feishu',
              phase: 'connect',
              message: 'connection refused',
            },
          ],
        },
      ],
    });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStatus({
      'daemon-url': 'http://daemon:9',
      token: 'secret',
      timeout: 50,
    });

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://daemon:9',
      token: 'secret',
    });
    expect(mockGetChannelWorkerControl).toHaveBeenCalledWith({ timeoutMs: 50 });
    expect(mockReadServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('enabled'),
    );
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '[Channel] Startup failure (workspace=/work, channel=feishu, phase=connect): connection refused',
    );
  });

  // 【補足】リモート問い合わせが失敗したら、ローカルの PID ファイルへ切り替えたりせず、
  // エラーを標準エラーに出して終了コード 1 になることを検証する。
  it('reports remote status failures on stderr', async () => {
    mockGetChannelWorkerControl.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStatus({ 'daemon-url': 'http://daemon:9' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
    );
    expect(mockReadServiceInfo).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】チャネルごとのセッション数（会話ルートの件数）の集計を検証する。
  // serve 管理ならデーモン用の ~/.qwen/channels/daemon/<ワークスペースハッシュ>/routes.json をすべて合算し、
  // 単独起動なら共有の ~/.qwen/channels/sessions.json を読む。
  describe('session counts', () => {
    // 【補足】期待するファイルパスの末尾部分と、ルート 1 件分のデータを作るヘルパー群。
    const daemonRoutes = (workspace: string) =>
      path.join('channels', 'daemon', workspace, 'routes.json');
    const standaloneSessions = path.join('channels', 'sessions.json');

    const routeEntry = (channelName: string, sessionId: string) => ({
      sessionId,
      target: {
        channelName,
        senderId: 'sender',
        chatId: 'chat',
        isGroup: false,
      },
      cwd: '/work',
    });

    function serveInfo(channels: string[]) {
      return {
        owner: 'serve' as const,
        pid: 1234,
        servePid: 1234,
        workerPid: 5678,
        startedAt: new Date().toISOString(),
        channels,
      };
    }

    // 【補足】パス末尾 → JSON 内容 の対応表を受け取り、readFileSync がその内容を返すようにする。
    // 想定外のパスを読もうとしたら例外にして、余計なファイルを読んでいないことも検出できるようにしている。
    function mockRouteFiles(files: Record<string, unknown>) {
      // Every candidate file exists, so the directory-entry filter is the only
      // thing keeping a stray non-directory out of the read path.
      // 候補ファイルがすべて存在する条件にしているので、ディレクトリでない余分な項目が読み取り経路に入るのを防ぐのはディレクトリエントリーの絞り込みだけ。
      mockExistsSync.mockImplementation((target) =>
        String(target).endsWith('.json'),
      );
      mockReadFileSync.mockImplementation((target) => {
        const suffix = Object.keys(files).find((candidate) =>
          String(target).endsWith(candidate),
        );
        if (suffix === undefined) {
          throw new Error(`unexpected read: ${String(target)}`);
        }
        return JSON.stringify(files[suffix]);
      });
    }

    beforeEach(() => {
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`process.exit: ${String(code)}`);
      });
    });

    it('counts daemon-persisted routes for a single-workspace serve pidfile', async () => {
      // A single-workspace daemon writes no workers[]/workspaceCwd, so the
      // count must not depend on resolving a workspace from the pidfile.
      // 単一ワークスペースのデーモンは workers[] や workspaceCwd を書かないので、件数の集計を PID ファイルからのワークスペース解決に依存させない。
      mockReadServiceInfo.mockReturnValue(serveInfo(['wechat-bot']));
      mockReaddirSync.mockReturnValue([
        { name: 'ws-a', isDirectory: () => true },
      ]);
      mockRouteFiles({
        [daemonRoutes('ws-a')]: {
          'wechat-bot:sender:chat': routeEntry('wechat-bot', 'session-1'),
        },
      });

      await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringMatching(/^wechat-bot\s+1$/),
      );
      expect(mockReadFileSync).toHaveBeenCalledWith(
        expect.stringContaining(daemonRoutes('ws-a')),
        'utf-8',
      );
      expect(mockReadFileSync).not.toHaveBeenCalledWith(
        expect.stringContaining(standaloneSessions),
        'utf-8',
      );
    });

    // 【補足】複数ワークスペース（ws-a, ws-b）の routes.json を合算し、対象チャネル（wechat-bot）の件数だけを数えること、
    // ディレクトリでない項目（stray.json）の下は読まないことを検証する。
    it('sums routes across daemon workspaces and skips non-directories', async () => {
      mockReadServiceInfo.mockReturnValue(serveInfo(['wechat-bot']));
      mockReaddirSync.mockReturnValue([
        { name: 'ws-a', isDirectory: () => true },
        { name: 'ws-b', isDirectory: () => true },
        { name: 'stray.json', isDirectory: () => false },
      ]);
      mockRouteFiles({
        [daemonRoutes('ws-a')]: {
          'wechat-bot:sender:chat': routeEntry('wechat-bot', 'session-1'),
        },
        [daemonRoutes('ws-b')]: {
          'wechat-bot:sender2:chat2': routeEntry('wechat-bot', 'session-2'),
          'other:sender:chat': routeEntry('other', 'session-3'),
        },
      });

      await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringMatching(/^wechat-bot\s+2$/),
      );
      expect(mockReadFileSync).not.toHaveBeenCalledWith(
        expect.stringContaining(path.join('stray.json', 'routes.json')),
        'utf-8',
      );
    });

    // 【補足】デーモン用の状態ディレクトリがまだ無い（ENOENT）場合、エラーにせず 0 件と表示することを検証する。
    it('reports zero when the daemon state directory does not exist', async () => {
      mockReadServiceInfo.mockReturnValue(serveInfo(['wechat-bot']));
      mockReaddirSync.mockImplementation(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringMatching(/^wechat-bot\s+0$/),
      );
      expect(mockReadFileSync).not.toHaveBeenCalled();
    });

    // 【補足】単独起動（owner: 'channel'）のサービスでは、従来どおり共有の sessions.json を読み、
    // デーモン用ディレクトリの走査（readdirSync）はしないことを検証する。
    it('still reads the shared sessions.json for a standalone channel service', async () => {
      mockReadServiceInfo.mockReturnValue({
        owner: 'channel',
        pid: 1234,
        startedAt: new Date().toISOString(),
        channels: ['telegram'],
      });
      mockRouteFiles({
        [standaloneSessions]: {
          'telegram:sender:chat': routeEntry('telegram', 'session-1'),
        },
      });

      await expect(invokeStatus()).rejects.toThrow('process.exit: 0');

      expect(mockWriteStdoutLine).toHaveBeenCalledWith(
        expect.stringMatching(/^telegram\s+1$/),
      );
      expect(mockReaddirSync).not.toHaveBeenCalled();
    });
  });
});
