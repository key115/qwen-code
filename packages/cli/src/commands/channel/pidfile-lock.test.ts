import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { withChannelPidfileLock } from './pidfile-lock.js';

// 【補足】このファイルの役割: pidfile-lock.ts の withChannelPidfileLock()（PID ファイル操作をプロセス間ロックで
// 守る関数）の単体テスト。モックを使わず、実際の proper-lockfile と一時ディレクトリで、
// ディレクトリ作成時の権限、ロックの取得・解放、競合時のエラー内容、例外時の解放を検証する。
// この関数は pidfile.ts の PID ファイル読み書きや serve/server/pr-watch-store.ts から使われる。

describe('withChannelPidfileLock', () => {
  const tempDirs: string[] = [];
  // 【補足】Windows ではファイル権限（mode）の意味が異なるため、権限を確かめるテストだけを POSIX 環境に限定する。
  const itPosix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】PID ファイルの親ディレクトリがなければ、指定した権限（0700 = 所有者のみ）で作成することを検証する。
  itPosix('creates a missing directory with the requested dirMode', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'private', 'service.pid');

    expect(
      withChannelPidfileLock(pidfile, () => 'locked', { dirMode: 0o700 }),
    ).toBe('locked');
    expect(fs.statSync(path.dirname(pidfile)).mode & 0o777).toBe(0o700);
  });

  // 【補足】ロックを取って処理を実行し、その戻り値を返した後、ロック用の <pidfile>.lock が消えている（解放済み）ことを検証する。
  it('acquires and releases the real synchronous proper-lockfile adapter', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    expect(withChannelPidfileLock(pidfile, () => 'locked')).toBe('locked');
    expect(fs.existsSync(`${pidfile}.lock`)).toBe(false);
  });

  // 【補足】別の保持者がロックを持ったままの場合、再試行を使い切ると ELOCKED のエラーになり、
  // メッセージに対象パスと「何秒後に放置ロックとして回収されるか（10 seconds）」が含まれることを検証する。
  // 運用者がエラーを見て、待てば回復するのか判断できるようにするため。
  it('describes exhausted lock contention and its stale recovery window', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');
    fs.mkdirSync(path.dirname(pidfile), { recursive: true });
    const release = lockfile.lockSync(pidfile, {
      realpath: false,
      stale: 10_000,
    });

    try {
      let thrown: NodeJS.ErrnoException | undefined;
      try {
        withChannelPidfileLock(pidfile, () => undefined);
      } catch (error) {
        thrown = error as NodeJS.ErrnoException;
      }

      expect(thrown?.code).toBe('ELOCKED');
      expect(thrown?.message).toContain(pidfile);
      expect(thrown?.message).toContain('10 seconds');
    } finally {
      release();
    }
  });

  // 【補足】ロック中の処理が例外を投げても例外はそのまま伝わり、ロックは解放されている（すぐに再取得できる）ことを検証する。
  // try/finally による解放漏れがないことの確認。
  it('releases the lock when the protected operation throws', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-channel-pid-lock-'),
    );
    tempDirs.push(tempDir);
    const pidfile = path.join(tempDir, 'channels', 'service.pid');

    expect(() =>
      withChannelPidfileLock(pidfile, () => {
        throw new Error('operation failed');
      }),
    ).toThrow('operation failed');
    expect(withChannelPidfileLock(pidfile, () => 'reacquired')).toBe(
      'reacquired',
    );
  });
});
