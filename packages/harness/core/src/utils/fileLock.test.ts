/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireFileLock, withFileLock } from './fileLock.js';

// 【補足】このファイルの役割: fileLock.ts の withFileLock を実ファイル（一時ディレクトリ）で検証する。
// withFileLock は proper-lockfile を使ったプロセス間ファイルロックで、設定ファイルや
// MCP OAuth トークンなどの「読み込み→変更→書き込み（read-modify-write）」を直列化するために使われる。
// 異常系（ロック喪失・取得エラー）は fileLock.compromised.test.ts でモックを使って検証している。

// 【補足】テストごとに新しい一時ディレクトリを作り、終了後に再帰削除する。

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('withFileLock', () => {
  // 【補足】8 個のインクリメントを同時に開始する。各処理は「読む→5ms 待つ→+1 して書く」ため、
  // ロックがなければ複数が同じ値を読んで更新が失われ、最終値が 8 未満になる。
  // ロックで直列化されていれば必ず '8' になる。
  it('runs overlapping read-modify-writes one after another, so none is lost', async () => {
    const file = join(dir, 'counter.json');
    writeFileSync(file, '0');
    const increment = () =>
      withFileLock(file, async () => {
        const value = Number(readFileSync(file, 'utf-8'));
        await new Promise((resolve) => setTimeout(resolve, 5));
        writeFileSync(file, String(value + 1));
      });

    await Promise.all(Array.from({ length: 8 }, increment));

    expect(readFileSync(file, 'utf-8')).toBe('8');
  });

  // 【補足】先に acquireFileLock でロックを保持した状態で withFileLock を呼ぶ。
  // 第 3 引数 50 は待機時間（ms）で、テストを速く終わらせるために短くしている。
  // ロックを取れないときは「ロックなしで書き込む」のではなく、エラーで失敗し action を実行しないことを確認する。
  it('reports the lock it cannot take instead of updating unlocked', async () => {
    const file = join(dir, 'busy.json');
    const lock = await acquireFileLock(file);
    let ran = false;
    try {
      await expect(
        withFileLock(file, async () => {
          ran = true;
        }, 50),
      ).rejects.toThrow(/another process is writing it/);
    } finally {
      await lock.release();
    }
    expect(ran).toBe(false);
  });
});
