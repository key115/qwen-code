/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Entry } from '../../protocol/transcript/entry.js';
import { WriterCoordinator } from './append-coordinator.js';

// 【補足】このファイルの役割: WriterCoordinator（append-coordinator.ts）の単体テスト。
// WriterCoordinator はプロセス内で「ファイルパス → AppendChannel」を 1 対 1 に管理する調整役で、
// TranscriptStore（store.ts）が保持する。acquire(path) で参照カウント付きのリース（lease = 利用権）を返し、
// 同じファイルへの書き込みはすべて同じチャネルを通るので、書き手が複数いても行の順序が崩れない。
// ここでは 1) シンボリックリンク経由の別名パスも同じチャネルにまとめる、2) あるリースの解放が他に影響しない、
// 3) fork 先ファイルの作成は排他的（先勝ち）である、の 3 点を実ファイルで検証する。
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function title(value: string): Entry {
  return {
    type: 'custom-title',
    sessionId: 'session-1',
    customTitle: value,
  };
}

describe('WriterCoordinator', () => {
  // 【補足】real/ と、それを指すシンボリックリンク alias/ の両方から同じ session.jsonl を acquire する。
  // パスを実体（realpath）に正規化して同じチャネルを共有するので、filePath が一致し、書き込み順も保たれる。
  // 別チャネルになると 2 つの書き手が同じファイルへ無秩序に追記して行が混ざる恐れがある。
  it('shares one ordered channel across real and symlinked paths', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'transcript-coordinator-'),
    );
    tempDirs.push(root);
    const realDirectory = path.join(root, 'real');
    const aliasDirectory = path.join(root, 'alias');
    await fs.mkdir(realDirectory);
    await fs.symlink(realDirectory, aliasDirectory, 'dir');
    const coordinator = new WriterCoordinator({ flushIntervalMs: 60_000 });
    const realLease = await coordinator.acquire(
      path.join(realDirectory, 'session.jsonl'),
    );
    const aliasLease = await coordinator.acquire(
      path.join(aliasDirectory, 'session.jsonl'),
    );

    expect(aliasLease.filePath).toBe(realLease.filePath);
    const first = realLease.append([title('first')]);
    const second = aliasLease.append([title('second')]);
    await aliasLease.barrier();
    await Promise.all([first, second]);

    const lines = (await fs.readFile(realLease.filePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { customTitle: string });
    expect(lines.map((entry) => entry.customTitle)).toEqual([
      'first',
      'second',
    ]);
    await coordinator.close();
  });

  // 【補足】同じファイルのリースを 2 つ取り、1 つを release しても、もう 1 つは引き続き書ける（参照カウント方式）。
  // 解放済みリースへの追記は 'AppendChannelLease is released' で拒否される。
  it('releasing one lease does not affect another lease', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'transcript-coordinator-'),
    );
    tempDirs.push(root);
    const coordinator = new WriterCoordinator({ flushIntervalMs: 0 });
    const filePath = path.join(root, 'session.jsonl');
    const firstLease = await coordinator.acquire(filePath);
    const secondLease = await coordinator.acquire(filePath);

    await firstLease.release();
    expect(() => firstLease.append([title('rejected')])).toThrow(
      'AppendChannelLease is released',
    );
    await secondLease.append([title('accepted')]);
    await secondLease.release();

    const content = await fs.readFile(filePath, 'utf8');
    expect(content).toContain('"customTitle":"accepted"');
    await coordinator.close();
  });

  // 【補足】セッションを fork（分岐）するとき、同じ新ファイルを 2 者が同時に作ろうとしても先に作った方だけが成功し、
  // 後者は EEXIST で失敗する（勝者の内容が上書きされない）。衝突後も通常の acquire で追記は続けられる。
  it('uses exclusive create for competing fork targets', async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'transcript-coordinator-'),
    );
    tempDirs.push(root);
    const coordinator = new WriterCoordinator();
    const filePath = path.join(root, 'fork.jsonl');

    await coordinator.createFileExclusive(filePath, [title('winner')]);
    await expect(
      coordinator.createFileExclusive(filePath, [title('loser')]),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    const lease = await coordinator.acquire(filePath);
    await lease.append([title('continued after collision')]);
    await lease.release();

    const content = await fs.readFile(filePath, 'utf8');
    expect(content).toContain('"customTitle":"winner"');
    expect(content).not.toContain('loser');
    expect(content).toContain('"customTitle":"continued after collision"');
    await coordinator.close();
  });
});
