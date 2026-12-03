// 【補足】このファイルの役割: cronTasksLock.ts（永続 cron スケジューラー用のプロジェクト単位ロック
// `scheduled_tasks.lock`）の単体テスト。複数セッションが同じプロジェクトを開いていても、
// ファイル保存タスクを発火させるのは 1 セッションだけ、という排他を検証する。
// ロックの中身は { pid, sessionId, lockId }。pid が生きていれば尊重し、死んでいるか壊れていれば奪取する。
// 実ファイルシステムを使い、Storage.setRuntimeBaseDir() で保存先を一時ディレクトリへ差し替える。
// 呼び出し元の実装は packages/core/src/services/cronScheduler.ts（スケジューラー起動・停止時）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLockFilePath,
  releaseLock,
  tryAcquireLock,
} from './cronTasksLock.js';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';

// Hook for the takeover-race test: runs just before the implementation
// renames the lock file aside, so a test can interleave a competing
// takeover between the stale inspection and the rename. Pass-through
// while null.
//
// 日本語
// 奪取競合テスト用のフック: 実装がロックファイルを脇へ rename する直前に呼ばれるので、
// テストは「古いロックの検査」と「rename」の間に、競合するセッションの奪取を割り込ませられる。null の間は素通し。
// 【補足】vi.hoisted() は vi.mock() ファクトリー（ファイル先頭へ巻き上げられる）から参照するために必要。
const renameHook = vi.hoisted(() => ({
  current: null as ((src: string) => Promise<void>) | null,
}));

// 【補足】rename だけをフック付きラッパーに置き換え、他の fs 関数は本物を使う部分モック。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: (async (
      src: Parameters<typeof actual.rename>[0],
      dst: Parameters<typeof actual.rename>[1],
    ) => {
      if (renameHook.current) await renameHook.current(String(src));
      return actual.rename(src, dst);
    }) as typeof actual.rename,
  };
});

describe('cronTasksLock', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lock-test-'));
    // Lock lives under the user runtime dir, not the working tree; redirect
    // that base into the test temp dir.
    // ロックは作業ツリーではなくユーザーの実行時ディレクトリに置かれる。その基準をテスト用一時ディレクトリへ差し替える。
    Storage.setRuntimeBaseDir(tmpDir);
  });

  afterEach(async () => {
    renameHook.current = null;
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】ロックファイルがプロジェクトの作業ツリーではなく ~/.qwen/tmp/<project-hash>/ に置かれることを確認。
  describe('getLockFilePath', () => {
    it('resolves to the per-project runtime dir, not the working tree', () => {
      const lock = getLockFilePath('/project');
      expect(lock).toBe(
        path.join(
          Storage.getGlobalTempDir(),
          getProjectHash('/project'),
          'scheduled_tasks.lock',
        ),
      );
      expect(lock.startsWith('/project')).toBe(false);
    });
  });

  // 【補足】lockId による「フェンシング」: 同じ pid・sessionId でも lockId が違えば別の保持者として扱う。
  // セッションのリロードで新旧スケジューラーが一瞬共存しても、新しい方が古いロックを自分のものと誤認しないため。
  describe('lockId fencing', () => {
    it('does not treat a different lockId as an idempotent re-acquire', async () => {
      expect(await tryAcquireLock(tmpDir, 'session-1', 'lock-a')).toBe(true);
      // Session-reload scenario from the file header: a fresh scheduler
      // shares our pid and sessionId but carries a new lockId. The old
      // holder's pid is alive (it is ours), so this must not adopt.
      //
      // 日本語
      // ファイルヘッダーで説明しているセッションリロードの状況: 新しいスケジューラーは pid と sessionId が
      // 同じだが、新しい lockId を持つ。古い保持者の pid は生きている（自分自身なので）から、引き継いではならない。
      expect(await tryAcquireLock(tmpDir, 'session-1', 'lock-b')).toBe(false);
      const content = JSON.parse(
        await fs.readFile(getLockFilePath(tmpDir), 'utf-8'),
      );
      expect(content.lockId).toBe('lock-a');
    });

    it('re-acquires idempotently when the lockId matches', async () => {
      expect(await tryAcquireLock(tmpDir, 'session-1', 'lock-a')).toBe(true);
      expect(await tryAcquireLock(tmpDir, 'session-1', 'lock-a')).toBe(true);
    });

    it('releaseLock with a different lockId leaves the lock in place', async () => {
      expect(await tryAcquireLock(tmpDir, 'session-1', 'lock-a')).toBe(true);
      await releaseLock(tmpDir, 'session-1', 'lock-b');
      await expect(fs.access(getLockFilePath(tmpDir))).resolves.toBeUndefined();
      // The matching lockId still releases it. （一致する lockId なら解放できる）
      await releaseLock(tmpDir, 'session-1', 'lock-a');
      await expect(fs.access(getLockFilePath(tmpDir))).rejects.toThrow();
    });
  });

  // 【補足】tryAcquireLock の基本動作と競合時の排他性の検証。戻り値 true = 取得成功、false = 他者が保持中。
  describe('tryAcquireLock', () => {
    it('acquires when no lock file exists', async () => {
      expect(await tryAcquireLock(tmpDir, 'session-1')).toBe(true);
      const raw = await fs.readFile(getLockFilePath(tmpDir), 'utf-8');
      const content = JSON.parse(raw);
      expect(content.pid).toBe(process.pid);
      expect(content.sessionId).toBe('session-1');
    });

    it('re-acquires own lock (idempotent)', async () => {
      await tryAcquireLock(tmpDir, 'session-1');
      expect(await tryAcquireLock(tmpDir, 'session-1')).toBe(true);
    });

    it('fails when another live process holds the lock', async () => {
      // Own pid: alive on every platform (PID 1 doesn't exist on
      // Windows, so it would read as a stale lock there). The foreign
      // sessionId keeps it from counting as this session's own lock.
      //
      // 日本語
      // 自分の pid を使う: どのプラットフォームでも生きている（PID 1 は Windows に存在しないので、
      // そこでは古いロックと判定されてしまう）。sessionId を別物にしておくことで、このセッション自身の
      // ロックとは見なされない。
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, sessionId: 'other' }),
      );
      expect(await tryAcquireLock(tmpDir, 'session-1')).toBe(false);
    });

    it('takes over when lock owner PID is dead', async () => {
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      // Use an absurdly high PID that's almost certainly not running （ほぼ確実に動いていない、ありえないほど大きな PID を使う）
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: 2147483647, sessionId: 'dead' }),
      );
      expect(await tryAcquireLock(tmpDir, 'session-1')).toBe(true);
      const raw = await fs.readFile(lockPath, 'utf-8');
      const content = JSON.parse(raw);
      expect(content.pid).toBe(process.pid);
    });

    it('takes over malformed lock file', async () => {
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.writeFile(lockPath, 'NOT JSON{{{');
      expect(await tryAcquireLock(tmpDir, 'session-1')).toBe(true);
    });

    // 【補足】Promise.all で 2 つの取得を同時に走らせても成功は 1 つだけ。排他作成フラグ `wx`
    // （ファイルが既にあれば失敗する）により OS レベルで原子的に保証される。
    it('grants only one of two concurrent acquisitions', async () => {
      const results = await Promise.all([
        tryAcquireLock(tmpDir, 'session-1'),
        tryAcquireLock(tmpDir, 'session-2'),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    // 【補足】死んだロックの奪取が同時に 2 つ起きても、勝つのは 1 つだけであることの確認。
    it('grants only one concurrent takeover of a dead lock', async () => {
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: 2147483647, sessionId: 'dead' }),
      );
      const results = await Promise.all([
        tryAcquireLock(tmpDir, 'session-1'),
        tryAcquireLock(tmpDir, 'session-2'),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    // 【補足】奪取の競合: 「古いロックを検査 → 脇へ rename」の間に別セッションが奪取を完了していた場合、
    // rename で動かしたのは新しいロックなので、元に戻して自分は取得失敗（false）にならなければならない。
    // これを守らないと、生きている保持者のロックを消して 2 セッションが同時に発火してしまう。
    it('does not displace a fresh lock created after the stale inspection', async () => {
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: 2147483647, sessionId: 'dead' }),
      );

      // Between inspecting the stale lock and renaming it aside, a
      // competing session completes its own takeover: the stale file is
      // replaced by a fresh, live lock.
      //
      // 日本語
      // 古いロックを検査してから脇へ rename するまでの間に、競合するセッションが自分の奪取を完了する:
      // 古いファイルは新しい生きたロックに置き換わる。
      renameHook.current = async (src) => {
        if (src !== lockPath) return;
        renameHook.current = null;
        await fs.rm(lockPath, { force: true });
        await fs.writeFile(
          lockPath,
          JSON.stringify({ pid: process.pid, sessionId: 'winner' }),
        );
      };

      expect(await tryAcquireLock(tmpDir, 'loser')).toBe(false);
      // The competing session's lock must survive the failed takeover. （競合セッションのロックは、失敗した奪取の後も残っていなければならない）
      const surviving = JSON.parse(await fs.readFile(lockPath, 'utf-8'));
      expect(surviving.sessionId).toBe('winner');
    });
  });

  // 【補足】releaseLock は自分が保持しているロックだけを削除し、他者のロックや存在しないロックには何もしないこと。
  describe('releaseLock', () => {
    it('deletes lock file when we own it', async () => {
      await tryAcquireLock(tmpDir, 'session-1');
      await releaseLock(tmpDir, 'session-1');
      await expect(fs.access(getLockFilePath(tmpDir))).rejects.toThrow();
    });

    it('does not delete lock owned by another session', async () => {
      const lockPath = getLockFilePath(tmpDir);
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: 1, sessionId: 'other' }),
      );
      await releaseLock(tmpDir, 'session-1');
      // File should still exist （ファイルは残っているはず）
      const raw = await fs.readFile(lockPath, 'utf-8');
      expect(JSON.parse(raw).sessionId).toBe('other');
    });

    it('is a no-op when lock file does not exist', async () => {
      // Should not throw （例外を投げないこと）
      await releaseLock(tmpDir, 'session-1');
    });
  });
});
