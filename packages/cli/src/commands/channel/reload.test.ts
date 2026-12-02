import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: reload.ts の `qwen channel reload` コマンド（稼働中の qwen serve デーモンに
// チャネルワーカーの再起動を依頼する）のテスト。SDK の DaemonClient と出力関数をモックにして、
//   - デーモン URL / トークンの決定順（コマンドライン引数 > 環境変数 > 既定値 http://127.0.0.1:4170）
//   - 成功時のワーカー状態の表示と終了コード 0、失敗時の標準エラー出力と終了コード 1
//   - 一部チャネルの起動失敗（startupFailures）の表示形式
// を検証する。

// 【補足】vi.hoisted で作るモック。DaemonClient はコンストラクターとして呼ばれ、reloadChannelWorker を持つオブジェクトを返す。
const mockReloadChannelWorker = vi.hoisted(() => vi.fn());
const mockDaemonClient = vi.hoisted(() =>
  vi.fn(() => ({ reloadChannelWorker: mockReloadChannelWorker })),
);
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/sdk/daemon', () => ({
  DaemonClient: mockDaemonClient,
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

import { reloadCommand } from './reload.js';

// 【補足】handler はオプショナルなプロパティなので NonNullable で undefined を除いた関数型を得る。
type ReloadHandler = NonNullable<typeof reloadCommand.handler>;

// 【補足】yargs の必須フィールド（_ と $0）を補ってハンドラーを直接呼ぶヘルパー。
async function runHandler(argv: Record<string, unknown>): Promise<void> {
  await (reloadCommand.handler as ReloadHandler)({
    _: [],
    $0: 'qwen',
    ...argv,
  } as never);
}

describe('channel reload command', () => {
  // 【補足】process.exit を実際に終了しないモックに置き換え、デーモン関連の環境変数を未設定にして
  // 開発者の環境変数がテスト結果に影響しないようにする。
  beforeEach(() => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.unstubAllEnvs();
    vi.stubEnv('QWEN_DAEMON_URL', undefined);
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    vi.stubEnv('QWEN_DAEMON_TOKEN', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mockReloadChannelWorker.mockReset();
    mockDaemonClient.mockClear();
    mockWriteStdoutLine.mockClear();
    mockWriteStderrLine.mockClear();
  });

  // 【補足】--daemon-url と --token を指定した場合、それで DaemonClient を作り、再読み込み後のワーカー状態
  // （state, channels, pid, restarts）を 1 行で標準出力に表示して終了コード 0 で終わることを検証する。
  it('reloads via the resolved daemon URL/token and prints the snapshot', async () => {
    mockReloadChannelWorker.mockResolvedValue({
      reloaded: true,
      worker: {
        enabled: true,
        state: 'running',
        channels: ['telegram'],
        pid: 4321,
        restartCount: 2,
      },
    });

    await runHandler({ 'daemon-url': 'http://daemon:9', token: 'secret' });

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://daemon:9',
      token: 'secret',
    });
    expect(mockReloadChannelWorker).toHaveBeenCalledTimes(1);
    const line = mockWriteStdoutLine.mock.calls[0]?.[0] as string;
    expect(line).toContain('state=running');
    expect(line).toContain('channels=telegram');
    expect(line).toContain('pid=4321');
    expect(line).toContain('restarts=2');
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】引数も環境変数もなければ既定の URL を使い、token キー自体を渡さないことを検証する。
  it('defaults the daemon URL and omits the token when neither flag nor env is set', async () => {
    mockReloadChannelWorker.mockResolvedValue({
      reloaded: true,
      worker: { enabled: true, state: 'running', channels: [] },
    });

    await runHandler({});

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:4170',
    });
  });

  // 【補足】引数がなければ環境変数 QWEN_DAEMON_URL / QWEN_SERVER_TOKEN を使うことを検証する。
  it('falls back to QWEN_DAEMON_URL and QWEN_SERVER_TOKEN from the environment', async () => {
    vi.stubEnv('QWEN_DAEMON_URL', 'http://env-daemon:5');
    vi.stubEnv('QWEN_SERVER_TOKEN', 'env-token');
    mockReloadChannelWorker.mockResolvedValue({
      reloaded: true,
      worker: { enabled: true, state: 'running', channels: [] },
    });

    await runHandler({});

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://env-daemon:5',
      token: 'env-token',
    });
  });

  // 【補足】デーモン呼び出しが失敗したら、理由を標準エラーに出して終了コード 1 で終わることを検証する。
  it('reports failures on stderr and exits non-zero', async () => {
    mockReloadChannelWorker.mockRejectedValue(new Error('no channel worker'));

    await runHandler({ 'daemon-url': 'http://daemon:9' });

    const line = mockWriteStderrLine.mock.calls[0]?.[0] as string;
    expect(line).toContain('Reload failed');
    expect(line).toContain('no channel worker');
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】再読み込み自体は成功したが一部のチャネルが接続に失敗した場合、その失敗内容を標準出力に表示することを検証する。
  it('prints partial startup failures from a successful reload', async () => {
    mockReloadChannelWorker.mockResolvedValue({
      reloaded: true,
      worker: {
        enabled: true,
        state: 'running',
        channels: ['telegram'],
        startupFailures: [
          {
            channel: 'feishu',
            phase: 'connect',
            message: 'connection refused',
          },
        ],
      },
    });

    await runHandler({});

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '[Channel] Startup failure (channel=feishu, phase=connect): connection refused',
    );
  });

  // 【補足】再読み込みが失敗し、エラーの body に構造化された起動失敗の一覧が含まれる場合、
  // ワークスペース・チャネル・フェーズ・コード付きで標準エラーに表示することを検証する。
  it('prints structured startup failures from a failed reload body', async () => {
    mockReloadChannelWorker.mockRejectedValue(
      Object.assign(new Error('reload failed'), {
        body: {
          code: 'channel_worker_start_failed',
          startupFailures: [
            {
              workspaceCwd: '/work',
              channel: 'telegram',
              phase: 'connect',
              code: 'ECONNREFUSED',
              message: 'connection refused',
            },
          ],
        },
      }),
    );

    await runHandler({});

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '[Channel] Startup failure (workspace=/work, channel=telegram, phase=connect, code=ECONNREFUSED): connection refused',
    );
  });
});
