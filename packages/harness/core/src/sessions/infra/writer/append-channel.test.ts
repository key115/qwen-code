/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AppendChannel（append-channel.ts）の単体テスト。
// AppendChannel は 1 つの transcript ファイル（正規化済みパス）専用の「順序付き追記キュー」で、
// エントリを溜めてまとめて書き込み（バッチ化）、ファイル末尾の改行を保証し、
// 最初の I/O 失敗で自らを使用不能（poisoned）にする。セッションや親子関係・重複排除の知識は持たない。
// WriterCoordinator がファイルパスごとに 1 つ作って共有する。
// ここではファイルシステムをメモリ上の Map で実装した偽物に差し替え、実ディスクに触れずに検証する。
import { describe, expect, it, vi } from 'vitest';
import { AppendChannel } from './append-channel.js';
import type { TranscriptFileSystem } from './append-channel-file-system.js';
import type { FileHandle } from 'node:fs/promises';

// 【補足】TranscriptFileSystem の偽物。files（パス → 内容 Buffer）の Map が仮想ディスクになる。
// open() はフラグに応じて振る舞いを変える:
//   - 'a' / 'a+'（追記）: ファイルが無ければ空で作る。
//   - 'wx'（排他的新規作成）: 既にあれば Node.js と同じく EEXIST エラー、無ければ空で作る。
// 返すファイルハンドルは stat / read / write / writeFile / close だけを持つ最小限の偽物。
// read/write の position が null のときは「ファイル末尾」として扱う（Node.js の追記書き込みの模倣）。
function createMockFileSystem(): TranscriptFileSystem & {
  files: Map<string, Buffer>;
} {
  const files = new Map<string, Buffer>();
  return {
    files,
    mkdir: vi.fn().mockResolvedValue(undefined),
    open: vi.fn(async (filePath, flags) => {
      if (flags === 'a' || flags === 'a+') {
        if (!files.has(filePath)) {
          files.set(filePath, Buffer.alloc(0));
        }
      }
      if (flags === 'wx') {
        if (files.has(filePath)) {
          const error = new Error('EEXIST') as NodeJS.ErrnoException;
          error.code = 'EEXIST';
          throw error;
        }
        files.set(filePath, Buffer.alloc(0));
      }
      const buffer = files.get(filePath) ?? Buffer.alloc(0);
      return {
        stat: async () => ({
          size: buffer.length,
        }),
        read: async (
          b: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const pos = position === null ? buffer.length : position;
          const copied = buffer.copy(b, offset, pos, pos + length);
          return { bytesRead: copied };
        },
        write: async (
          data: Buffer,
          offset: number,
          length: number,
          position: number | null,
        ) => {
          const dataBuffer = data.subarray(offset, offset + length);
          const pos = position === null ? buffer.length : position;
          const before = buffer.subarray(0, pos);
          const after = buffer.subarray(pos + dataBuffer.length);
          files.set(filePath, Buffer.concat([before, dataBuffer, after]));
          return { bytesWritten: dataBuffer.length };
        },
        writeFile: async (data: Buffer) => {
          files.set(filePath, Buffer.from(data));
        },
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as FileHandle;
    }),
    appendFile: vi.fn(async (filePath, data) => {
      const existing = files.get(filePath) ?? Buffer.alloc(0);
      files.set(filePath, Buffer.concat([existing, Buffer.from(data)]));
    }),
    rm: vi.fn(async (filePath) => {
      files.delete(filePath);
    }),
  };
}

describe('AppendChannel', () => {
  // 【補足】append したエントリが JSONL（JSON + 改行）として書かれること。
  // flushIntervalMs: 0 は、バッファを溜める待ち時間（既定 100ms）をなくしてすぐ書かせるための設定。
  it('appends encoded JSONL entries', async () => {
    const fs = createMockFileSystem();
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
      flushIntervalMs: 0,
    });

    await channel.append([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await channel.flush();

    const content = fs.files.get('/tmp/t.jsonl')?.toString('utf8');
    expect(content).toContain('"type":"user"');
    expect(content).toContain('"uuid":"u1"');
    expect(content?.endsWith('\n')).toBe(true);
  });

  // 【補足】既存ファイルの末尾が改行で終わっていない場合（前回のクラッシュで途切れた等）、
  // 追記前に改行を補って、新しいエントリが壊れた行と連結されないようにすること。
  // 正規表現の s フラグは「. が改行にもマッチする」指定。
  it('ensures a trailing newline before appending', async () => {
    const fs = createMockFileSystem();
    fs.files.set('/tmp/t.jsonl', Buffer.from('existing'));
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
      flushIntervalMs: 0,
    });

    await channel.append([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await channel.flush();

    const content = fs.files.get('/tmp/t.jsonl')?.toString('utf8');
    expect(content).toMatch(/existing\n.*"type":"user"/s);
  });

  // 【補足】readAll() でファイルに確定済み（committed）の内容をすべて読み出せること。
  it('reads all committed data', async () => {
    const fs = createMockFileSystem();
    fs.files.set('/tmp/t.jsonl', Buffer.from('{"type":"user"}\n'));
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
    });

    const all = await channel.readAll();
    expect(all.toString('utf8')).toBe('{"type":"user"}\n');
  });

  // 【補足】書き込みが失敗（ここではディスクフル）したら、その append は reject され、
  // 以後の append は同じエラーで即座に（同期的に）失敗する＝チャネルが毒された状態になる。
  // 失敗後に書き続けて記録の順序や整合性が崩れるのを防ぐため。
  it('poisons itself after a file system failure', async () => {
    const fs = createMockFileSystem();
    fs.appendFile = vi.fn().mockRejectedValue(new Error('disk full'));
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
      flushIntervalMs: 0,
    });

    await expect(
      channel.append([
        { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
      ]),
    ).rejects.toThrow('disk full');

    expect(() => channel.append([])).toThrow('disk full');
  });

  // 【補足】コミット後に呼ばれる観察者（commitObserver）が失敗しても、エントリ自体は既にファイルに
  // 書けているのでチャネルは毒されず、続けて append・close できること。
  // 実装側は失敗を console.warn で報告するので、vi.spyOn でそれを黙らせ、最後に元に戻している。
  it('does not poison the channel when a commit observer fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fs = createMockFileSystem();
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
      flushIntervalMs: 0,
      commitObserver: vi.fn().mockRejectedValue(new Error('observer failed')),
    });

    await channel.append([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await channel.flush();

    expect(fs.files.get('/tmp/t.jsonl')?.toString('utf8')).toContain('"type":"user"');

    await channel.append([
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01.000Z', parentUuid: 'u1', isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);
    await channel.close();
    warnSpy.mockRestore();
  });

  // 【補足】close() 後の append は 'AppendChannel is closed' で同期的に例外になる。
  it('closes cleanly and rejects further appends', async () => {
    const fs = createMockFileSystem();
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
    });

    await channel.close();
    expect(() =>
      channel.append([
        { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
      ]),
    ).toThrow('AppendChannel is closed');
  });

  // 【補足】createExclusive() は 'wx' でファイルを新規作成し、初期エントリを書き込む
  // （既存ファイルがあれば上書きせず失敗させる。fork 先の新規 transcript 作成などで使う【推測】）。
  it('creates a transcript exclusively', async () => {
    const fs = createMockFileSystem();
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
    });

    await channel.createExclusive([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z', parentUuid: null, isSidechain: false, cwd: '/', sessionId: 's1', userType: 'external', version: '1', message: {} },
    ]);

    const content = fs.files.get('/tmp/t.jsonl')?.toString('utf8');
    expect(content).toContain('"type":"user"');
  });

  // 【補足】deleteFile() でファイルが削除されること（セッション削除や書き直しで使う【推測】）。
  it('deletes the transcript file', async () => {
    const fs = createMockFileSystem();
    fs.files.set('/tmp/t.jsonl', Buffer.from('old'));
    const channel = new AppendChannel({
      filePath: '/tmp/t.jsonl',
      fileSystem: fs,
    });

    await channel.deleteFile();
    expect(fs.files.has('/tmp/t.jsonl')).toBe(false);
  });
});
