/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LockManager, isLockActivelyHeld } from './lock.js';

// 【補足】このファイルの役割: envprep/lock.ts（ファイルベースの排他ロック）のテスト。
// 複数の CLI プロセスが同時に起動しても Portable Git などを二重にダウンロード・展開しないよう、
// <baseDir>/.locks/<リソース名>.lock を O_EXCL（既に存在すれば作成失敗）で作ってロックとする。
// ロックファイルには pid・ownerId（UUID）・作成時刻・ホスト名を JSON で書く。
// 「古い（stale）ロック」= 所有プロセスが死んでいる、または mtime が 30 秒以上更新されていないもの。
// 所有者はハートビートで 10 秒ごとに mtime を更新（touch）して生存を示す。
// 主な利用元は envprep/backgroundPreparation.ts・gitBashPreparer.ts 等のインストーラー【推測】。

describe('LockManager', () => {
  let tmpDir: string;
  let lockManager: LockManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'envprep-lock-test-'));
    lockManager = new LockManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】取得時に .locks ディレクトリとロックファイルが作られ、所有者情報が JSON で記録されること。
  it('creates lock dir and lock file on acquireLock', () => {
    const handle = lockManager.acquireLock('test-resource');

    const lockFile = path.join(tmpDir, '.locks', 'test-resource.lock');
    expect(fs.existsSync(lockFile)).toBe(true);

    const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(data.pid).toBe(process.pid);
    expect(data.ownerId).toBeDefined();
    expect(data.createdAt).toBeDefined();
    expect(data.hostname).toBeDefined();

    handle.release();
  });

  it('removes lock file on release', () => {
    const handle = lockManager.acquireLock('test-resource');
    handle.release();

    expect(
      fs.existsSync(path.join(tmpDir, '.locks', 'test-resource.lock')),
    ).toBe(false);
  });

  // 【補足】同じプロセスでも別の LockManager からの二重取得は拒否される（pid だけでなく生存判定で判断するため）。
  // 「別プロセスが取得済み」の状況を、生きている自プロセスの pid で再現している。
  it('throws when lock is already held by current process', () => {
    const handle = lockManager.acquireLock('test-resource');

    const anotherManager = new LockManager(tmpDir);
    expect(() => anotherManager.acquireLock('test-resource')).toThrow(
      /Another process/,
    );

    handle.release();
  });

  it('allows acquiring lock after previous holder released', () => {
    lockManager.acquireLock('test-resource').release();

    const handle = lockManager.acquireLock('test-resource');
    handle.release();
  });

  // 【補足】ロック保持中にプロセスがクラッシュした場合の救済。存在しない pid（999999999）の
  // ロックファイルは古いとみなして削除し、新たに取得できること。これが無いと永久にインストールできなくなる。
  it('treats stale lock with dead PID as acquirable', () => {
    const lockDir = path.join(tmpDir, '.locks');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'test-resource.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 999999999,
        ownerId: 'old-owner',
        createdAt: new Date().toISOString(),
        hostname: os.hostname(),
      }),
    );

    const handle = lockManager.acquireLock('test-resource');
    handle.release();
  });

  // 【補足】pid が生きていても（pid の再利用やハングの可能性）、mtime が閾値（30 秒）を大きく超えて
  // 91 秒前のままならハートビートが止まっているとみなして取得できること。utimesSync で mtime を過去にずらす。
  it('treats lock with old mtime as acquirable', () => {
    const lockDir = path.join(tmpDir, '.locks');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'test-resource.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        ownerId: 'old-owner',
        createdAt: new Date().toISOString(),
        hostname: os.hostname(),
      }),
    );
    const old = new Date(Date.now() - 91_000);
    fs.utimesSync(lockFile, old, old);

    const handle = lockManager.acquireLock('test-resource');
    handle.release();
  });

  // 【補足】touch()（ハートビート）は自分が所有者のときだけ mtime を更新する。
  // 前半: 自分のロックなら mtime が新しくなる。
  // 後半: ファイルが別の ownerId に書き換えられた（古いと判定され他者に奪われた）後は更新しない。
  // 他人のロックを延命してしまうと、相手が死んでもロックが解放されなくなるため。
  it('touch updates mtime only when owner matches', () => {
    const handle = lockManager.acquireLock('test-resource');
    const lockFile = path.join(tmpDir, '.locks', 'test-resource.lock');
    const before = new Date(Date.now() - 30_000);
    fs.utimesSync(lockFile, before, before);

    handle.touch();
    expect(fs.statSync(lockFile).mtimeMs).toBeGreaterThan(before.getTime());

    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        ownerId: 'other-owner',
        createdAt: new Date().toISOString(),
      }),
    );
    const old = new Date(Date.now() - 30_000);
    fs.utimesSync(lockFile, old, old);

    handle.touch();
    expect(fs.statSync(lockFile).mtimeMs).toBeLessThan(Date.now() - 20_000);
  });

  // 【補足】release() も所有者確認をしてから削除する。自分のロックが奪われた後に release しても、
  // 新しい所有者のロックファイルを消して排他を壊さないこと。
  it('release does not delete a lock owned by another owner', () => {
    const handle = lockManager.acquireLock('test-resource');
    const lockFile = path.join(tmpDir, '.locks', 'test-resource.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        ownerId: 'other-owner',
        createdAt: new Date().toISOString(),
      }),
    );

    handle.release();

    expect(fs.existsSync(lockFile)).toBe(true);
  });
});

// 【補足】isLockActivelyHeld() は「他者が今まさにロックを持っているか」を判定する。
// インストーラーが、別プロセスの完了を待つべきかを決めるために使う。
describe('isLockActivelyHeld', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'envprep-lock-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns false for non-existent file', () => {
    expect(isLockActivelyHeld(path.join(tmpDir, 'nope.lock'))).toBe(false);
  });

  it('returns true for lock held by current process', () => {
    const lockFile = path.join(tmpDir, 'active.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        ownerId: 'owner',
        createdAt: new Date().toISOString(),
      }),
    );
    expect(isLockActivelyHeld(lockFile)).toBe(true);
  });

  it('returns false for lock with dead PID', () => {
    const lockFile = path.join(tmpDir, 'dead.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 999999999,
        ownerId: 'owner',
        createdAt: new Date().toISOString(),
      }),
    );
    expect(isLockActivelyHeld(lockFile)).toBe(false);
  });

  it('returns false for stale mtime', () => {
    const lockFile = path.join(tmpDir, 'old.lock');
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        ownerId: 'owner',
        createdAt: new Date().toISOString(),
      }),
    );
    const old = new Date(Date.now() - 91_000);
    fs.utimesSync(lockFile, old, old);

    expect(isLockActivelyHeld(lockFile)).toBe(false);
  });

  // 【補足】JSON が壊れている（他プロセスが書き込み途中の可能性がある）場合は、安全側に倒して
  // 「保持中」とみなす。ファイルの存在だけで判断する実装（readLockFile が null → existsSync）。
  it('returns true for malformed JSON while file exists', () => {
    const lockFile = path.join(tmpDir, 'bad.lock');
    fs.writeFileSync(lockFile, 'not-json');
    expect(isLockActivelyHeld(lockFile)).toBe(true);
  });
});
