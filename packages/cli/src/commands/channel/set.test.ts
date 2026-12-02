/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: set.ts の `qwen channel set <names..>` コマンドのテスト。
// このコマンドは起動中の qwen serve デーモンに HTTP で接続し（SDK の DaemonClient）、
// どのチャネルを動かすか（全部 'all' か名前の列挙）を切り替える。
// SDK と標準出力/標準エラーの書き込みヘルパーをモックにして、名前の正規化、接続先・トークンの決定、
// 引数エラー、リモートエラー、起動失敗（startupFailures）の表示を検証する。

// 【補足】vi.hoisted で作ったモックは vi.mock の工場関数（ファイル先頭へ巻き上げられる）より先に用意されるため参照できる。
// mockDaemonClient は `new DaemonClient(...)` の代わりで、setChannelWorkerSelection だけを持つオブジェクトを返す。
const mockSetSelection = vi.hoisted(() => vi.fn());
const mockDaemonClient = vi.hoisted(() =>
  vi.fn(() => ({ setChannelWorkerSelection: mockSetSelection })),
);
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/sdk/daemon', () => ({ DaemonClient: mockDaemonClient }));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

import { setCommand } from './set.js';

// 【補足】yargs のパースを通さず、コマンドの handler を直接呼ぶヘルパー。`_` と `$0` は yargs が必ず付ける項目。
async function runHandler(argv: Record<string, unknown>): Promise<void> {
  if (!setCommand.handler) throw new Error('set handler missing');
  await setCommand.handler({ _: [], $0: 'qwen', ...argv } as never);
}

describe('channel set command', () => {
  // 【補足】process.exit は本当に終了するとテストランナーごと止まるので、何もしない関数に差し替えて
  // 終了コードだけを検証する。デーモン接続先・トークンの環境変数は undefined にして、テスト実行環境の値の影響を排除する。
  // setChannelWorkerSelection は既定で「変更あり・部分失敗なし」の成功結果を返す。
  beforeEach(() => {
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.unstubAllEnvs();
    vi.stubEnv('QWEN_DAEMON_URL', undefined);
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    vi.stubEnv('QWEN_DAEMON_TOKEN', undefined);
    mockSetSelection.mockResolvedValue({
      changed: true,
      replaced: false,
      partial: false,
      state: { transition: 'idle', workers: [] },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  // 【補足】チャネル名の前後空白を除き、重複を最初の出現順を保って取り除くこと、
  // --daemon-url / --token / --timeout の引数がそのまま SDK に渡ること、成功時に終了コード 0 になることを検証する。
  it('trims and deduplicates names while preserving first occurrence order', async () => {
    await runHandler({
      names: [' discord ', 'telegram', 'discord'],
      'daemon-url': 'http://daemon:9',
      token: 'secret',
      timeout: 1234,
    });

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://daemon:9',
      token: 'secret',
    });
    expect(mockSetSelection).toHaveBeenCalledWith(
      { mode: 'names', names: ['discord', 'telegram'] },
      { timeoutMs: 1234 },
    );
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  // 【補足】'all' 単独なら mode: 'all' の選択になること、引数で接続先・トークンを指定しなければ
  // 環境変数 QWEN_DAEMON_URL / QWEN_DAEMON_TOKEN が使われることを検証する。
  it('accepts all by itself and uses daemon environment defaults', async () => {
    vi.stubEnv('QWEN_DAEMON_URL', 'http://env-daemon:7');
    vi.stubEnv('QWEN_DAEMON_TOKEN', 'env-secret');

    await runHandler({ names: ['all'] });

    expect(mockDaemonClient).toHaveBeenCalledWith({
      baseUrl: 'http://env-daemon:7',
      token: 'env-secret',
    });
    expect(mockSetSelection).toHaveBeenCalledWith({ mode: 'all' }, undefined);
  });

  // 【補足】'all' と個別名の混在は意味が曖昧なので、SDK を読み込む前（＝デーモンへ通信する前）に
  // エラーメッセージを出して終了コード 1 で終わることを検証する。
  it('rejects all mixed with named channels before loading the SDK', async () => {
    await runHandler({ names: ['all', 'telegram'] });

    expect(mockDaemonClient).not.toHaveBeenCalled();
    expect(mockSetSelection).not.toHaveBeenCalled();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('all'),
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】デーモン側の呼び出しが失敗（reject）したら、そのエラーメッセージを標準エラーに出して終了コード 1 になることを検証する。
  it('prints remote errors and exits non-zero', async () => {
    mockSetSelection.mockRejectedValueOnce(new Error('start failed'));

    await runHandler({ names: ['telegram'] });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('start failed'),
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  // 【補足】選択の切り替え自体は成功したが一部のチャネル起動に失敗した（partial: true）場合、
  // ワーカーごとの startupFailures を 1 行ずつ整形して標準出力に出すことを検証する。
  it('prints partial startup failures returned by a successful selection', async () => {
    mockSetSelection.mockResolvedValueOnce({
      changed: true,
      replaced: false,
      partial: true,
      state: {
        transition: 'idle',
        workers: [
          {
            workspaceCwd: '/work',
            state: 'running',
            channels: ['telegram'],
            startupFailures: [
              {
                channel: 'feishu',
                phase: 'connect',
                code: 'ECONNREFUSED',
                message: 'connection refused',
              },
            ],
          },
        ],
      },
    });

    await runHandler({ names: ['all'] });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      '[Channel] Startup failure (workspace=/work, channel=feishu, phase=connect, code=ECONNREFUSED): connection refused',
    );
  });

  // 【補足】デーモンがワーカー起動失敗を 502 エラーで返し、レスポンス本文（error.body）に
  // 構造化された startupFailures が入っている場合、それを整形して標準エラーに出し終了コード 1 になることを検証する。
  // Object.assign で Error にプロパティ body を追加し、SDK が投げるエラーを模している。
  it('prints structured startup failures from a 502 error body', async () => {
    mockSetSelection.mockRejectedValueOnce(
      Object.assign(new Error('worker failed'), {
        body: {
          code: 'channel_worker_start_failed',
          startupFailures: [
            {
              workspaceCwd: '/work',
              channel: 'telegram',
              phase: 'connect',
              message: 'invalid token',
            },
          ],
        },
      }),
    );

    await runHandler({ names: ['telegram'] });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '[Channel] Startup failure (workspace=/work, channel=telegram, phase=connect): invalid token',
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
