/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile, mkdir, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';

// ---------------------------------------------------------------------------
// Mocks — must be declared before any module that imports them
// ---------------------------------------------------------------------------
// モックは、それをインポートするすべてのモジュールより先に宣言する。

vi.mock('@qwen-code/core', () => ({
  BRAND_FIXED_CLI_BIN: 'qwen',
  runLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
  GLOBAL_CONFIG_DIR: '.qwen',
}));

// Mock child_process.execSync so that isCliProcess() sees the CLI bin name in the
// output for the current test process. Without this, the vitest runner is not
// recognized as a CLI process and locks are treated as stale.
// isCliProcess() がこのテストプロセスの出力から CLI の実行ファイル名を見つけられるよう、
// child_process.execSync をモックにする。これがないと
// vitest の実行器を CLI と認識できず、ロックが古いと判定される。
vi.mock('node:child_process', () => ({
  execSync: vi.fn((_cmd: string) => 'qwen --version\n'),
}));

let tmpDir: string;
let LOCK_PATH: string;

const origHome = process.env['HOME'];

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'lock-test-'));
  await mkdir(join(tmpDir, '.qwen'), { recursive: true });
  LOCK_PATH = join(tmpDir, '.qwen', 'update.lock');
  // Override HOME so the lock module uses our temp dir
  // ロックのモジュールがテストの一時ディレクトリを使うよう、HOME を上書きする。
  process.env['HOME'] = tmpDir;
});

afterEach(async () => {
  process.env['HOME'] = origHome;
  await rm(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト

describe('updateLock', () => {
  // We need fresh imports each time since the module caches homedir()
  // at module load time. Use dynamic import with resetModules.
  // モジュールは読み込み時に homedir() をキャッシュするため、
  // 毎回 resetModules と動的インポートで新しく読み込む。

  beforeEach(() => {
    vi.resetModules();
  });

  it('should acquire and release lock successfully', async () => {
    const { acquireLock, releaseLock } = await import('../updateLock.js');

    const handle = await acquireLock();
    expect(handle).toBeDefined();

    // Verify lock file exists
    // ロックファイルが存在することを確認する。
    expect(existsSync(LOCK_PATH)).toBe(true);

    // Verify lock content
    // ロックの内容を確認する。
    const content = await readFile(LOCK_PATH, 'utf-8');
    const lockInfo = JSON.parse(content);
    expect(lockInfo.pid).toBe(process.pid);
    expect(lockInfo.hostname).toBe(hostname());
    expect(lockInfo.timestamp).toBeDefined();

    // Release
    // 解放する
    await releaseLock(handle);

    // Lock file should be removed
    // ロックファイルは削除される想定。
    expect(existsSync(LOCK_PATH)).toBe(false);
  });

  it('should fail to acquire lock when already held', async () => {
    const { acquireLock, releaseLock } = await import('../updateLock.js');

    const handle = await acquireLock();

    // Second acquire should fail because the lock is held by a "CLI process"
    // "CLI process" がロックを保持しているので、2 回目の取得は失敗する。
    await expect(acquireLock()).rejects.toThrow(
      'Another update process is running',
    );

    await releaseLock(handle);
  });

  it('should clean up stale lock and re-acquire', async () => {
    const { acquireLock, releaseLock } = await import('../updateLock.js');

    // Write a stale lock with a dead PID
    // 終了した PID の古いロックを書き込む。
    const staleLock = {
      pid: 99999,
      timestamp: new Date(Date.now() - 120_000).toISOString(), // 2 minutes ago （2 分前）
      hostname: 'old-host',
    };
    await mkdir(join(tmpDir, '.qwen'), { recursive: true });
    await writeFile(LOCK_PATH, JSON.stringify(staleLock));

    // Should succeed by cleaning up the stale lock
    // 古いロックを片付けて取得に成功する想定。
    const handle = await acquireLock();
    expect(handle).toBeDefined();

    // Verify new lock has current PID
    // 新しいロックの PID が現在のプロセスのものか確認する。
    const content = await readFile(LOCK_PATH, 'utf-8');
    const lockInfo = JSON.parse(content);
    expect(lockInfo.pid).toBe(process.pid);

    await releaseLock(handle);
  });

  it('isLocked should return true for active lock', async () => {
    const { acquireLock, releaseLock, isLocked } = await import(
      '../updateLock.js'
    );

    expect(await isLocked()).toBe(false);

    const handle = await acquireLock();
    expect(await isLocked()).toBe(true);

    await releaseLock(handle);
    expect(await isLocked()).toBe(false);
  });

  it('isLocked should return false for stale lock', async () => {
    const { isLocked } = await import('../updateLock.js');

    // Write a stale lock with a dead PID
    // 終了した PID の古いロックを書き込む。
    const staleLock = {
      pid: 99999,
      timestamp: new Date(Date.now() - 120_000).toISOString(),
      hostname: 'old-host',
    };
    await writeFile(LOCK_PATH, JSON.stringify(staleLock));

    expect(await isLocked()).toBe(false);
  });

  it('isLocked should return false when no lock file', async () => {
    const { isLocked } = await import('../updateLock.js');
    expect(await isLocked()).toBe(false);
  });

  it('isLocked should return true for empty lock file', async () => {
    const { isLocked } = await import('../updateLock.js');

    await mkdir(join(tmpDir, '.qwen'), { recursive: true });
    await writeFile(LOCK_PATH, '');

    expect(await isLocked()).toBe(true);
  });

  it('isLocked should return true for corrupt lock file', async () => {
    const { isLocked } = await import('../updateLock.js');

    await mkdir(join(tmpDir, '.qwen'), { recursive: true });
    await writeFile(LOCK_PATH, '{invalid json');

    expect(await isLocked()).toBe(true);
  });

  it('should not treat recent empty lock file as stale', async () => {
    const { acquireLock } = await import('../updateLock.js');

    // Write an empty lock file (simulates concurrent create+write race)
    // 空のロックファイルを書き、並行する作成と書き込みの競合を模擬する。
    await mkdir(join(tmpDir, '.qwen'), { recursive: true });
    await writeFile(LOCK_PATH, '');

    // acquireLock should fail because the empty file is recent (mtime < 30s)
    // 空ファイルが新しい（mtime < 30 秒）ので acquireLock は失敗する。
    await expect(acquireLock()).rejects.toThrow(
      'Another update process is running',
    );
  });

  it('should treat old empty lock file as stale and re-acquire', async () => {
    const { acquireLock, releaseLock } = await import('../updateLock.js');

    // Write an empty lock file and backdate its mtime by 60 seconds
    // 空のロックファイルを書き、その mtime を 60 秒前にする。
    await mkdir(join(tmpDir, '.qwen'), { recursive: true });
    await writeFile(LOCK_PATH, '');
    const pastTime = new Date(Date.now() - 60_000);
    await utimes(LOCK_PATH, pastTime, pastTime);

    // acquireLock should succeed by cleaning up the stale empty lock
    // 古い空のロックを片付けて acquireLock が成功する想定。
    const handle = await acquireLock();
    expect(handle).toBeDefined();

    const content = await readFile(LOCK_PATH, 'utf-8');
    const lockInfo = JSON.parse(content);
    expect(lockInfo.pid).toBe(process.pid);

    await releaseLock(handle);
  });
});
