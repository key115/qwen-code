/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AutoDream のメモリ統合（consolidation）用ロック（./consolidationLock.ts）のテスト。
// メモリディレクトリ内の .consolidate-lock ファイル 1 つで 2 つの情報を表す:
//   - ファイル本文: 統合処理中のプロセス ID（PID）。空なら処理中のプロセスは無い
//   - ファイルの更新時刻（mtime）: 最後に統合が成功した時刻（次回実行の時間判定に使う「水位線 watermark」）
// 複数の CLI プロセスが同時に統合処理を走らせないための排他制御と、実行間隔の判定を兼ねている。
// 実ファイル（一時ディレクトリ）を使い、プロセス生存確認（process.kill(pid, 0)）は必要に応じてスパイで差し替える。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  markConsolidationComplete,
  readLastConsolidatedAt,
  tryAcquireConsolidationLock,
} from './consolidationLock.js';

const tempDirs: string[] = [];

async function makeMemoryDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-dream-lock-'));
  tempDirs.push(dir);
  return dir;
}

describe('consolidationLock', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs.splice(0).map((dir) =>
        fs.rm(dir, {
          recursive: true,
          force: true,
        }),
      ),
    );
  });

  // 【補足】ロック取得の基本動作:
  //   1. 初回取得は成功し、前回統合時刻として 0（一度も統合していない）を返す
  //   2. 保持中（本文が自プロセスの PID）にもう一度取得しようとすると null（取得失敗）
  //   3. markConsolidationComplete で保持者をクリアすると、再取得でき、前回時刻として正の mtime が返る
  it('clears the live holder after successful consolidation', async () => {
    const memoryDir = await makeMemoryDir();

    expect(await tryAcquireConsolidationLock(memoryDir)).toBe(0);
    expect(await tryAcquireConsolidationLock(memoryDir)).toBeNull();

    await markConsolidationComplete(memoryDir);

    const priorMtime = await tryAcquireConsolidationLock(memoryDir);
    expect(priorMtime).toEqual(expect.any(Number));
    expect(priorMtime).toBeGreaterThan(0);
  });

  // 【補足】ロックの保持者プロセスが既に終了している（統合が途中で中断された）場合、
  // そのロック取得時の mtime を「成功時刻」と誤認してはいけない（誤認すると次回の統合が丸 1 日抑止される）。
  // process.kill をスパイし、その PID に対して ESRCH（プロセスが存在しない）を投げさせて終了済みを再現する。
  // 期待: readLastConsolidatedAt は 0 を返し、古いロックファイルは削除される（ENOENT）。
  it('reclaims an exited holder before exposing the time-gate watermark', async () => {
    const memoryDir = await makeMemoryDir();
    const filePath = path.join(memoryDir, '.consolidate-lock');
    const exitedPid = 424242;
    await fs.writeFile(filePath, String(exitedPid), 'utf8');
    vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === exitedPid) {
        throw Object.assign(new Error('process does not exist'), { code: 'ESRCH' });
      }
      return true;
    });

    await expect(readLastConsolidatedAt(memoryDir)).resolves.toBe(0);
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】保持者が生存中（ここでは自分自身の PID）なら、ロックを残したまま mtime を返す。
  // これにより別プロセスは時間判定で実行を見送り、統合が二重に走らない。
  it('keeps an active holder as a time-gate suppression signal', async () => {
    const memoryDir = await makeMemoryDir();
    const filePath = path.join(memoryDir, '.consolidate-lock');
    await fs.writeFile(filePath, String(process.pid), 'utf8');

    await expect(readLastConsolidatedAt(memoryDir)).resolves.toBeGreaterThan(0);
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(String(process.pid));
  });
});
