/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WriterCoordinator（writer-coordinator.ts）の単体テスト。
// WriterCoordinator はプロセス内で transcript ファイルへの書き込みを一元管理する調整役で、
// 正規化したパスごとに AppendChannel を 1 つだけ作り、複数の利用者にはリースとして共有させる
// （同じファイルに複数のチャネルから同時に追記して行が混ざるのを防ぐ）。
// DefaultSessionTranscriptStore が内部で使う。ファイルシステムはメモリ上の偽物。
import { describe, expect, it, vi } from 'vitest';
import { WriterCoordinator } from './writer-coordinator.js';
import type { TranscriptFileSystem } from './append-channel-file-system.js';
import type { TranscriptPathFileSystem } from '../path/transcript-path-file-system.js';
import type { FileHandle } from 'node:fs/promises';

// 【補足】TranscriptFileSystem（書き込み用）と TranscriptPathFileSystem（realpath 用）を兼ねる偽物。
// realpath は入力をそのまま返すので、パス正規化は何もしない扱いになる。
function createMockFileSystem(): TranscriptFileSystem &
  TranscriptPathFileSystem & {
    files: Map<string, Buffer>;
  } {
  const files = new Map<string, Buffer>();
  return {
    files,
    realpath: vi.fn(async (p) => p),
    mkdir: vi.fn().mockResolvedValue(undefined),
    open: vi.fn(async (filePath, flags) => {
      if (flags === 'a' && !files.has(filePath)) {
        files.set(filePath, Buffer.alloc(0));
      }
      const buffer = files.get(filePath) ?? Buffer.alloc(0);
      return {
        stat: async () => ({ size: buffer.length }),
        read: async (b: Buffer, offset: number, length: number, position: number) => {
          const copied = buffer.copy(b, offset, position, position + length);
          return { bytesRead: copied };
        },
        write: async (data: string, position: number) => {
          const dataBuffer = Buffer.from(data, 'utf8');
          const before = buffer.subarray(0, position);
          const after = buffer.subarray(position + dataBuffer.length);
          files.set(filePath, Buffer.concat([before, dataBuffer, after]));
          return { bytesWritten: dataBuffer.length };
        },
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as FileHandle;
    }),
    appendFile: vi.fn(async (filePath, data) => {
      const existing = files.get(filePath) ?? Buffer.alloc(0);
      files.set(filePath, Buffer.concat([existing, Buffer.from(data)]));
    }),
    rm: vi.fn().mockResolvedValue(undefined),
  };
}

describe('WriterCoordinator', () => {
  // 【補足】同じパスで 2 回 acquire すると、両リースは同じファイル（同じチャネル）を指し、
  // 片方から append した内容が両方 release した後にファイルへ書かれていること。
  it('acquires one append channel per canonical path', async () => {
    const fs = createMockFileSystem();
    const coordinator = new WriterCoordinator({ fileSystem: fs });

    const leaseA = await coordinator.acquire('/tmp/t.jsonl');
    const leaseB = await coordinator.acquire('/tmp/t.jsonl');

    expect(leaseA.filePath).toBe('/tmp/t.jsonl');
    expect(leaseB.filePath).toBe('/tmp/t.jsonl');

    await leaseA.append([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await leaseA.release();
    await leaseB.release();

    const content = fs.files.get('/tmp/t.jsonl')?.toString('utf8');
    expect(content).toContain('"uuid":"u1"');
  });

  // 【補足】flushAll() で全チャネルのバッファがファイルに書き出されること（終了前の保存などで使う）。
  it('flushes all channels', async () => {
    const fs = createMockFileSystem();
    const coordinator = new WriterCoordinator({ fileSystem: fs });

    const lease = await coordinator.acquire('/tmp/t.jsonl');
    await lease.append([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await coordinator.flushAll();

    expect(fs.files.get('/tmp/t.jsonl')?.length).toBeGreaterThan(0);
    await lease.release();
  });

  // 【補足】close() 後のコーディネーターからは新たにチャネルを取得できない（'closed' エラー）。
  it('closes all channels', async () => {
    const fs = createMockFileSystem();
    const coordinator = new WriterCoordinator({ fileSystem: fs });

    const lease = await coordinator.acquire('/tmp/t.jsonl');
    await lease.release();
    await coordinator.close();

    await expect(coordinator.acquire('/tmp/t.jsonl')).rejects.toThrow('closed');
  });
});
