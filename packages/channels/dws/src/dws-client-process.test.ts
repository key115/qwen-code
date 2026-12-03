/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DwsClient（dws-client.ts）が外部 CLI `dws` を子プロセスで実行する際の
// 「タイムアウト時の強制終了」を検証するテスト。execFile 自体をモックに差し替え、実際のプロセスは起動しない。
// dws-client.ts では execFile の timeout（45 秒）で SIGTERM を送り、それでも終了しなければ
// 5 秒後に SIGKILL を送る二段構えになっている。これが壊れると、応答しない dws プロセスが
// 残り続けてチャンネルが固まる（ゾンビ化する）ため、独立したテストファイルで確認している。
import { execFile } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DwsClient, DwsCommandError } from './dws-client.js';

// 【補足】vi.mock は import より先に評価される（巻き上げ / hoisting）。これにより dws-client.ts が
// import する execFile も同じモック関数になり、テスト側から振る舞いを差し替えられる。
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

describe('DWS command process', () => {
  // 【補足】偽タイマーとモック実装はテスト間で持ち越さないよう毎回元に戻す。
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(execFile).mockReset();
  });

  // 【補足】タイムアウトしたコマンドが最終的に SIGKILL で強制終了され、呼び出し側には
  // DwsCommandError として失敗が返ることを検証する。手順:
  // 1. 偽タイマー（fake timers）にして時間経過をテストから制御する。
  // 2. execFile のモックは「何もしない子プロセス」を返し、完了コールバックを保持しておく。
  //    子プロセスの kill('SIGKILL') が呼ばれたときだけコールバックをエラーで呼び、終了を模擬する
  //    （SIGTERM では終了しない＝ハングしたプロセスを再現）。
  // 3. 50 秒進める（タイムアウト 45 秒 + 強制終了の猶予 5 秒）と SIGKILL が送られるはず。
  it('escalates a timed-out command to SIGKILL', async () => {
    vi.useFakeTimers();
    // 【補足】`let callback!:` の `!` は明確な代入アサーション（definite assignment assertion）。
    // 「後で必ず代入される」とコンパイラに伝え、未初期化エラーを抑える。
    let callback!: (
      error: NodeJS.ErrnoException | null,
      stdout: string,
      stderr: string,
    ) => void;
    const child = {
      exitCode: null as number | null,
      kill: vi.fn((signal: NodeJS.Signals) => {
        if (signal === 'SIGKILL') {
          child.exitCode = 1;
          callback(Object.assign(new Error('killed'), { code: null }), '', '');
        }
        return true;
      }),
    };
    vi.mocked(execFile).mockImplementation(((
      _file,
      _args,
      _options,
      receivedCallback,
    ) => {
      callback = receivedCallback;
      return child;
    }) as typeof execFile);

    // 【補足】assertCompatible() は内部で `dws version` 等を実行する。.catch で例外を値に変えておき、
    // 未処理の Promise 拒否（unhandled rejection）を防ぎつつ後で型を検証する。
    const result = new DwsClient({ executable: '/opt/dws' })
      .assertCompatible()
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50_000);

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await expect(result).resolves.toBeInstanceOf(DwsCommandError);
  });
});
