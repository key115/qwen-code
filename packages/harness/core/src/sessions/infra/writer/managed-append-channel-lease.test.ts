/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManagedAppendChannelLease（managed-append-channel-lease.ts）の単体テスト。
// リース（lease）は「共有の AppendChannel を一時的に借りている権利」を表すオブジェクトで、
// WriterCoordinator.acquire() が返す。利用者はリース経由で append / barrier / 読み出しを行い、
// 使い終わったら release() で返却する。返却時に書き込みが失敗していたら、その旨を
// コーディネーターに伝えてチャネルを破棄させる。チャネルとコーディネーターは必要なメソッドだけの偽物。
import { describe, expect, it, vi } from 'vitest';
import { ManagedAppendChannelLease } from './managed-append-channel-lease.js';
import type { AppendChannel } from './append-channel.js';
import type { WriterCoordinator } from './writer-coordinator.js';

describe('ManagedAppendChannelLease', () => {
  // 【補足】各操作がそのまま下層のチャネルに委譲され、release() でコーディネーターの release が
  // (パス, チャネル, failed=false) で呼ばれること。
  it('forwards operations to the channel and releases', async () => {
    const channel = {
      append: vi.fn().mockResolvedValue(undefined),
      barrier: vi.fn().mockResolvedValue(undefined),
      readTail: vi.fn().mockResolvedValue(Buffer.from('tail')),
      readAll: vi.fn().mockResolvedValue(Buffer.from('all')),
    } as unknown as AppendChannel;

    const coordinator = {
      release: vi.fn(),
    } as unknown as WriterCoordinator;

    const lease = new ManagedAppendChannelLease(coordinator, '/tmp/t.jsonl', channel);

    await lease.append([{ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} }]);
    await lease.barrier();
    const tail = await lease.readTail();
    const all = await lease.readAll();
    await lease.release();

    expect(channel.append).toHaveBeenCalled();
    expect(tail.toString()).toBe('tail');
    expect(all.toString()).toBe('all');
    expect(coordinator.release).toHaveBeenCalledWith('/tmp/t.jsonl', channel, false);
  });

  // 【補足】release() は返却前に barrier()（それまでの書き込み完了待ち）を行う。そこで失敗したら
  // 例外を呼び出し元に伝えつつ、コーディネーターには failed=true で返却し、壊れたチャネルを使い回させない。
  it('reports failure to the coordinator when barrier fails', async () => {
    const channel = {
      append: vi.fn().mockResolvedValue(undefined),
      barrier: vi.fn().mockRejectedValue(new Error('boom')),
    } as unknown as AppendChannel;

    const coordinator = {
      release: vi.fn(),
    } as unknown as WriterCoordinator;

    const lease = new ManagedAppendChannelLease(coordinator, '/tmp/t.jsonl', channel);

    await expect(lease.release()).rejects.toThrow('boom');
    expect(coordinator.release).toHaveBeenCalledWith('/tmp/t.jsonl', channel, true);
  });

  // 【補足】返却済みのリースを使うと 'released' を含むエラーで即座に失敗する（返却後の誤使用の検出）。
  it('throws when used after release', async () => {
    const channel = {
      barrier: vi.fn().mockResolvedValue(undefined),
    } as unknown as AppendChannel;
    const coordinator = {
      release: vi.fn(),
    } as unknown as WriterCoordinator;

    const lease = new ManagedAppendChannelLease(coordinator, '/tmp/t.jsonl', channel);
    await lease.release();

    expect(() => lease.append([])).toThrow('released');
  });
});
