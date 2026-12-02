import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: stop.ts の `qwen channel stop` コマンドのテスト。
// ローカルモードでは PID ファイル（service.pid）の記録を読み、SIGTERM → 最大 5 秒待機 → SIGKILL の順で
// 単独起動のチャネルサービスを止め、止まったことを確認できたときだけ記録を削除する。
// 記録に残るプロセス開始トークン（procStart）は、PID が別プロセスに再利用されていないかの確認に使う。
// --daemon-url 指定時は PID ファイルを見ず、SDK の DaemonClient でデーモン管理のチャネルを止める。
// PID ファイル操作・プロセス確認（isSameProcess）・SDK・出力ヘルパーをモックにして各分岐を検証する。

// 【補足】vi.mock の工場関数から参照するモック関数は vi.hoisted で先に用意する。
const mockReadServiceInfo = vi.hoisted(() => vi.fn());
const mockSignalService = vi.hoisted(() => vi.fn());
const mockWaitForExit = vi.hoisted(() => vi.fn());
const mockRemoveServiceInfo = vi.hoisted(() => vi.fn());
const mockIsSameProcess = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockPidFilePath = vi.hoisted(() =>
  vi.fn(() => '/tmp/qwen-stop-test/.qwen/channels/service.pid'),
);
const mockStopChannelWorker = vi.hoisted(() => vi.fn());
const mockDaemonClient = vi.hoisted(() =>
  vi.fn(() => ({ stopChannelWorker: mockStopChannelWorker })),
);

vi.mock('@qwen-code/sdk/daemon', () => ({ DaemonClient: mockDaemonClient }));

vi.mock('./pidfile.js', () => ({
  readServiceInfo: mockReadServiceInfo,
  signalService: mockSignalService,
  waitForExit: mockWaitForExit,
  removeServiceInfo: mockRemoveServiceInfo,
  pidFilePath: mockPidFilePath,
}));

vi.mock('@qwen-code/qwen-code-core', () => ({
  isSameProcess: mockIsSameProcess,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

import { stopCommand } from './stop.js';

// 【補足】単独起動（owner: 'channel'）で動作中のサービスを表す PID ファイルの記録。
const runningService = {
  owner: 'channel',
  pid: 1234,
  procStart: 'boot-id:recorded-start',
  startedAt: '2026-01-01T00:00:00.000Z',
  channels: ['telegram'],
};

async function invokeStop(argv: Record<string, unknown> = {}): Promise<void> {
  const handler = stopCommand.handler;
  if (!handler) throw new Error('stop handler missing');
  await handler({ _: [], $0: 'qwen', ...argv } as never);
}

// 【補足】process.exit を「process.exit: <コード>」という例外に置き換える。exit 後の処理が続かないよう
// 実際の終了と同じく制御を打ち切り、`rejects.toThrow(...)` で終了コードを検証できるようにする。
function exitThrows(): void {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit: ${String(code)}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stopCommand', () => {
  // 【補足】記録されたプロセス開始トークンが、SIGTERM 送信と終了待ち（5000ms 上限・200ms 間隔）の両方に
  // 渡されることを検証する。トークンが無いと、PID が再利用された無関係のプロセスにシグナルを送る恐れがある。
  it('threads the recorded process token through signal and wait operations', async () => {
    mockReadServiceInfo.mockReturnValue(runningService);
    mockSignalService.mockReturnValue('sent');
    mockWaitForExit.mockResolvedValue(true);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStop();

    expect(mockSignalService).toHaveBeenCalledWith(
      1234,
      'SIGTERM',
      'boot-id:recorded-start',
    );
    expect(mockWaitForExit).toHaveBeenCalledWith(
      1234,
      5000,
      200,
      'boot-id:recorded-start',
    );
  });

  // 【補足】qwen serve が管理するチャネルワーカーにはシグナルを送らず、記録も消さず、
  // 「qwen serve を止めよ」と案内して終了コード 1 になることを検証する。
  it('does not signal serve-owned channel workers', async () => {
    mockReadServiceInfo.mockReturnValue({
      owner: 'serve',
      pid: 1234,
      servePid: 1234,
      workerPid: 5678,
      startedAt: '2026-01-01T00:00:00.000Z',
      channels: ['telegram'],
    });
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockSignalService).not.toHaveBeenCalled();
    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('managed by qwen serve'),
    );
  });

  // 【補足】SIGTERM の送信が拒否され（'refused'）、トークン照合でプロセスがまだ同じサービスだと確認できた場合、
  // 記録を消さずに PID ファイルのパスを含むメッセージを出して終了コード 1 になることを検証する。
  // 'still running'（SIGKILL 後も生存）の文言は SIGTERM 段階では出さない。
  it('keeps the record of a service a refused SIGTERM left running', async () => {
    mockReadServiceInfo.mockReturnValue(runningService);
    mockSignalService.mockReturnValue('refused');
    mockIsSameProcess.mockReturnValue(true);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockIsSameProcess).toHaveBeenCalledWith(
      1234,
      'boot-id:recorded-start',
    );
    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('service.pid'),
    );
    expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('still running'),
    );
  });

  // 【補足】記録にトークンが無い（procStart: null）場合、そのプロセスがチャネルサービスだと断定できないので、
  // 「サービスが動いている」とは言わず、記録ファイルの場所（手動削除の案内）を示すことを検証する。
  it('does not assert a tokenless record is the service when SIGTERM fails', async () => {
    mockReadServiceInfo.mockReturnValue({
      ...runningService,
      procStart: null,
    });
    mockSignalService.mockReturnValue('refused');
    mockIsSameProcess.mockReturnValue(true);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('service.pid'),
    );
    expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('still running'),
    );
  });

  // 【補足】権限不足（'not-permitted'、例: 同じホームを共有する別ユーザーのプロセス）でシグナルを送れない場合、
  // 「Permission denied」と記録ファイルの場所を示し、記録は消さないことを検証する。
  it('points a permission-refused stop at the record and its owning user', async () => {
    mockReadServiceInfo.mockReturnValue({
      ...runningService,
      procStart: null,
    });
    mockSignalService.mockReturnValue('not-permitted');
    mockIsSameProcess.mockReturnValue(true);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Permission denied'),
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('service.pid'),
    );
  });

  // 【補足】SIGTERM が拒否されても、トークン照合でプロセスが既に居ない（isSameProcess が false）と確認できれば、
  // 古い記録を削除して終了コード 0 で終わることを検証する。
  it('cleans up a refused SIGTERM once the process is confirmed gone', async () => {
    mockReadServiceInfo.mockReturnValue(runningService);
    mockSignalService.mockReturnValue('refused');
    mockIsSameProcess.mockReturnValue(false);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 0');

    expect(mockRemoveServiceInfo).toHaveBeenCalledWith(runningService);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Failed to send signal — process may have already exited.',
    );
  });

  // 【補足】SIGTERM 後に時間内に終了せず（waitForExit が false）、SIGKILL を送っても残っている場合、
  // 記録を残したまま「still running」と記録ファイルの場所を表示して終了コード 1 になることを検証する。
  it('keeps the record of a service that survives SIGKILL', async () => {
    mockReadServiceInfo.mockReturnValue(runningService);
    mockSignalService.mockReturnValue('sent');
    mockWaitForExit.mockResolvedValue(false);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockSignalService).toHaveBeenCalledWith(
      1234,
      'SIGKILL',
      'boot-id:recorded-start',
    );
    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('still running'),
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('service.pid'),
    );
  });

  // 【補足】トークン無しの記録で SIGKILL 後も終了を確認できない場合、トークン null のまま SIGKILL を送り、
  // 「still running」とは断定せずに記録ファイルの場所を示すことを検証する。
  it('does not assert a tokenless record is the service when SIGKILL fails', async () => {
    mockReadServiceInfo.mockReturnValue({
      ...runningService,
      procStart: null,
    });
    mockSignalService.mockReturnValue('sent');
    mockWaitForExit.mockResolvedValue(false);
    exitThrows();

    await expect(invokeStop()).rejects.toThrow('process.exit: 1');

    expect(mockSignalService).toHaveBeenCalledWith(1234, 'SIGKILL', null);
    expect(mockRemoveServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('service.pid'),
    );
    expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('still running'),
    );
  });

  // 【補足】リモートモード: 引数（接続先・トークン・タイムアウト）が SDK に渡り、PID ファイルを読まずに
  // デーモン経由でチャネルを止め、「stopped」と表示することを検証する。
  it('stops daemon-managed channels remotely without touching the pidfile', async () => {
    mockStopChannelWorker.mockResolvedValueOnce({ changed: true });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStop({
      'daemon-url': 'http://daemon:9',
      token: 'secret',
      timeout: 75,
    });

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://daemon:9',
      token: 'secret',
    });
    expect(mockStopChannelWorker).toHaveBeenCalledWith({ timeoutMs: 75 });
    expect(mockReadServiceInfo).not.toHaveBeenCalled();
    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Daemon-managed channels stopped.',
    );
  });

  // 【補足】デーモン側で変化が無かった（changed: false）場合は「既に停止済み」と表示することを検証する。
  it('reports when daemon-managed channels are already stopped', async () => {
    mockStopChannelWorker.mockResolvedValueOnce({ changed: false });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStop({ 'daemon-url': 'http://daemon:9' });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Daemon-managed channels are already stopped.',
    );
    expect(mockReadServiceInfo).not.toHaveBeenCalled();
  });

  // 【補足】リモート停止が失敗しても、ローカルの PID ファイルによる停止へ切り替えず（別のサービスを誤って止めないため）、
  // エラーを表示して終了コード 1 になることを検証する。
  it('reports remote stop failures without falling through to standalone mode', async () => {
    mockStopChannelWorker.mockRejectedValueOnce(new Error('stop failed'));
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await invokeStop({ 'daemon-url': 'http://daemon:9' });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('stop failed'),
    );
    expect(mockReadServiceInfo).not.toHaveBeenCalled();
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
