/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StandardFileSystemService（fileSystemService.ts、ローカルディスク用の
// ファイル I/O 実装）とその補助関数の単体テスト。ReadFile / WriteFile / Edit などのツールは、
// Config.getFileSystemService() 経由でこのサービスを使ってファイルを読み書きする。
// 検証の柱:
//   - withReadFile: ファイルを「パス」で渡すか「開いたディスクリプタ」で渡すかの判定と、ハンドルを必ず 1 回だけ閉じること
//   - readTextFile: 実処理（readFileWithLineAndLimit）へ引数を正しく渡し、エンコーディング等のメタ情報を返すこと
//   - writeTextFile: BOM・非 UTF-8 エンコーディング・改行コード（CRLF）を元ファイルに合わせて保って書くこと
//   - Windows 固有: .bat/.cmd は CRLF、非 UTF-8 コードページでの .ps1 は UTF-8 BOM が必要
// fs/promises・os・システムエンコーディング検出・アトミック書き込みはすべてモックし、実ファイルには触れない。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import {
  StandardFileSystemService,
  needsUtf8Bom,
  resetUtf8BomCache,
  detectLineEnding,
  ensureCrlfLineEndings,
  type CoreReadTextCursorRequest,
  type CoreReadTextFileHandleRequest,
  type CoreWriteTextFileRequest,
} from './fileSystemService.js';
import { encodeTextFileContent } from './sync-file-encoding.js';
import { FileReadOpenError } from '../utils/file-read-source.js';

// 【補足】os.platform() とシステムエンコーディング（Windows のコードページ等）を切り替えるためのモック。
// vi.hoisted() は vi.mock() ファクトリー（ファイル先頭へ巻き上げられる）から参照するために必要。
const mockPlatform = vi.hoisted(() => vi.fn().mockReturnValue('linux'));
const mockGetSystemEncoding = vi.hoisted(() =>
  vi.fn().mockReturnValue('utf-8'),
);

vi.mock('fs/promises');
vi.mock('os', () => ({
  default: {
    platform: mockPlatform,
  },
  platform: mockPlatform,
}));
vi.mock('../utils/systemEncoding.js', () => ({
  getSystemEncoding: mockGetSystemEncoding,
}));

// 【補足】アトミック書き込みは、モック化した fs.writeFile をそのまま呼ぶ単純な実装に差し替える。
// これにより、テストは fs.writeFile に渡された最終的な内容（文字列か Buffer か）を検証できる。
vi.mock('../utils/atomicFileWrite.js', () => ({
  atomicWriteFile: vi.fn(
    async (
      filePath: string,
      data: string | Buffer,
      options?: { encoding?: BufferEncoding },
    ) => {
      const fsMock = await import('fs/promises');
      if (typeof data === 'string' && options?.encoding) {
        await fsMock.default.writeFile(filePath, data, options.encoding);
      } else {
        await fsMock.default.writeFile(filePath, data);
      }
    },
  ),
}));

// 【補足】readFileWithLineAndLimit（実際の読み込み処理）だけをモックし、引数の受け渡しを検証する。
vi.mock('../utils/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/fileUtils.js')>();
  return {
    ...actual,
    readFileWithLineAndLimit: vi.fn(),
  };
});

import { readFileWithLineAndLimit } from '../utils/fileUtils.js';

describe('StandardFileSystemService', () => {
  let fileSystem: StandardFileSystemService;

  beforeEach(() => {
    vi.resetAllMocks();
    resetUtf8BomCache();
    mockPlatform.mockReturnValue('linux');
    mockGetSystemEncoding.mockReturnValue('utf-8');
    fileSystem = new StandardFileSystemService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】Awaited<ReturnType<typeof f>> は「関数 f の戻り値の Promise を剥がした型」を得る TypeScript の型演算。
  // mockRead は readFileWithLineAndLimit が返す結果を指定内容で偽装するヘルパー。
  type ReadResult = Awaited<ReturnType<typeof readFileWithLineAndLimit>>;
  const mockRead = (content: string, over: Partial<ReadResult> = {}) =>
    vi.mocked(readFileWithLineAndLimit).mockResolvedValue({
      content,
      bom: false,
      encoding: 'utf-8',
      originalLineCount: 1,
      originalLineCountExact: true,
      truncatedByBytes: false,
      ...over,
    });
  async function write(
    path: string,
    content: string,
    _meta?: CoreWriteTextFileRequest['_meta'],
  ) {
    vi.mocked(fs.writeFile).mockResolvedValue();
    await fileSystem.writeTextFile({
      path,
      content,
      ...(_meta ? { _meta } : {}),
    });
  }
  // Writes `content` and expects `expected` to reach fs.writeFile as UTF-8 text. （`content` を書き込み、fs.writeFile に UTF-8 テキストとして `expected` が渡されたことを検証する）
  async function expectWrite(
    path: string,
    content: string,
    expected: string,
    _meta?: CoreWriteTextFileRequest['_meta'],
  ) {
    await write(path, content, _meta);
    expect(fs.writeFile).toHaveBeenCalledWith(path, expected, 'utf-8');
  }
  // Asserts the first fs.writeFile call wrote a Buffer to /test/file.txt. （最初の fs.writeFile 呼び出しが /test/file.txt に Buffer を書いたことを検証する）
  function writtenBuffer(): Buffer {
    const [writtenPath, data] = vi.mocked(fs.writeFile).mock.calls[0];
    expect(writtenPath).toBe('/test/file.txt');
    expect(data).toBeInstanceOf(Buffer);
    return data as Buffer;
  }
  // 【補足】実行環境の OS（と省略可能なシステムエンコーディング）を切り替えるヘルパー。
  const onHost = (platform: string, encoding?: string | null) => {
    mockPlatform.mockReturnValue(platform);
    if (encoding !== undefined) mockGetSystemEncoding.mockReturnValue(encoding);
  };

  // 【補足】withReadFile の振り分けロジックの検証:
  //   - Linux/macOS 以外の OS、または mediaDelivery が 'omni' のときは、ファイルを開かずパスで渡す
  //   - 通常ファイルでない（FIFO・デバイス等）か、サイズ 0（procfs/sysfs の疑似ファイル）ならパスで渡す
  //     （FIFO などは開くこと自体が副作用になり、疑似ファイルはサイズ 0 でも中身があるため）
  //   - それ以外は O_RDONLY | O_NONBLOCK | O_NOCTTY で開いたディスクリプタを渡し、コールバック完了後に 1 回だけ閉じる
  describe('withReadFile', () => {
    const regularStats = (size: number) =>
      ({
        size,
        isFile: () => true,
      }) as import('node:fs').Stats;

    it.each([
      ['win32', 'inline'],
      ['freebsd', 'inline'],
      ['linux', 'omni'],
    ] as const)(
      'keeps %s/%s on the pathname source',
      async (platform, mediaDelivery) => {
        onHost(platform);
        const operation = vi.fn(async () => 'result');
        expect(
          await fileSystem.withReadFile(
            { path: '/input', mediaDelivery },
            operation,
          ),
        ).toBe('result');
        expect(operation).toHaveBeenCalledWith({
          kind: 'path',
          path: '/input',
        });
        expect(fs.stat).not.toHaveBeenCalled();
        expect(fs.open).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['non-regular', { size: 0, isFile: (): boolean => false }],
      ['zero-length regular', { size: 0, isFile: (): boolean => true }],
    ] as const)(
      'keeps a %s linux inline read on the pathname source',
      async (_label, stats) => {
        vi.mocked(fs.stat).mockResolvedValue(
          stats as unknown as import('node:fs').Stats,
        );
        const operation = vi.fn(async () => 'result');
        expect(
          await fileSystem.withReadFile(
            { path: '/input', mediaDelivery: 'inline' },
            operation,
          ),
        ).toBe('result');
        expect(operation).toHaveBeenCalledWith({
          kind: 'path',
          path: '/input',
        });
        expect(fs.open).not.toHaveBeenCalled();
      },
    );

    // 【補足】コールバックが実行中（pending を待っている間）はハンドルを閉じず、完了後にちょうど 1 回閉じること。
    // 早く閉じるとコールバック内の読み込みが失敗し、閉じ忘れるとファイルディスクリプタがリークする。
    it('retains and closes once after the entire callback', async () => {
      const stats = regularStats(4);
      const close = vi.fn(async () => undefined);
      const handle = {
        stat: vi.fn(async () => stats),
        close,
      } as unknown as import('node:fs/promises').FileHandle;
      vi.mocked(fs.stat).mockResolvedValue(stats);
      vi.mocked(fs.open).mockResolvedValue(handle);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      const running = fileSystem.withReadFile(
        { path: '/input', mediaDelivery: 'inline' },
        async (source) => {
          expect(source).toEqual({
            kind: 'descriptor',
            fileHandle: handle,
            stats,
          });
          entered = true;
          await pending;
          return 'complete';
        },
      );
      try {
        await vi.waitFor(() => expect(entered).toBe(true));
        expect(close).not.toHaveBeenCalled();
      } finally {
        release();
      }
      expect(await running).toBe('complete');
      expect(close).toHaveBeenCalledTimes(1);
      expect(fs.open).toHaveBeenCalledWith(
        '/input',
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY,
      );
    });

    // 【補足】stat ではサイズ 4 だったが、開いた後の fstat でサイズ 0 だった（その間に差し替えられた）場合は、
    // ディスクリプタを閉じてパスで渡すこと。
    it('returns to the pathname source when the opened inode has no extent', async () => {
      vi.mocked(fs.stat).mockResolvedValue(regularStats(4));
      const close = vi.fn(async () => undefined);
      const handle = {
        stat: vi.fn(async () => ({ size: 0, isFile: () => true })),
        close,
      } as unknown as import('node:fs/promises').FileHandle;
      vi.mocked(fs.open).mockResolvedValue(handle);
      const operation = vi.fn(async () => 'result');
      expect(
        await fileSystem.withReadFile(
          { path: '/input', mediaDelivery: 'inline' },
          operation,
        ),
      ).toBe('result');
      expect(operation).toHaveBeenCalledWith({
        kind: 'path',
        path: '/input',
      });
      expect(close).toHaveBeenCalledTimes(1);
    });

    // 【補足】fstat・コールバック・close のどこで失敗しても、ハンドルはちょうど 1 回閉じられ、エラーが伝わること。
    // fstat の失敗は「開けなかった」ことを表す FileReadOpenError に包まれる。
    it.each(['stat', 'callback', 'close'])(
      'reports %s failure after closing exactly once',
      async (stage) => {
        const failure = new Error(stage);
        const stat =
          stage === 'stat'
            ? vi.fn().mockRejectedValue(failure)
            : vi.fn(async () => regularStats(4));
        const close =
          stage === 'close'
            ? vi.fn().mockRejectedValue(failure)
            : vi.fn(async () => undefined);
        const handle = {
          stat,
          close,
        } as unknown as import('node:fs/promises').FileHandle;
        vi.mocked(fs.stat).mockResolvedValue(regularStats(4));
        vi.mocked(fs.open).mockResolvedValue(handle);
        const operation = vi.fn(async () => {
          if (stage === 'callback') throw failure;
          return 'complete';
        });
        const running = fileSystem.withReadFile(
          { path: '/input', mediaDelivery: 'inline' },
          operation,
        );
        if (stage === 'stat') {
          await expect(running).rejects.toBeInstanceOf(FileReadOpenError);
          expect(operation).not.toHaveBeenCalled();
        } else await expect(running).rejects.toBe(failure);
        expect(close).toHaveBeenCalledTimes(1);
      },
    );
  });

  // 【補足】readTextFile は readFileWithLineAndLimit に引数（行・件数・バイト上限・キャッシュ済み stats）を
  // そのまま渡し、結果のエンコーディングや BOM 等を _meta として返すこと。行指定が無いときは limit: Infinity。
  describe('readTextFile', () => {
    it('should read file content and return ReadTextFileResponse', async () => {
      mockRead('Hello, World!');

      const result = await fileSystem.readTextFile({ path: '/test/file.txt' });

      expect(readFileWithLineAndLimit).toHaveBeenCalledWith({
        path: '/test/file.txt',
        limit: Infinity,
      });
      expect(result.content).toBe('Hello, World!');
      expect(result._meta?.bom).toBe(false);
      expect(result._meta?.encoding).toBe('utf-8');
    });

    it('should pass limit and line params to readFileWithLineAndLimit', async () => {
      mockRead('line 5', { originalLineCount: 100 });

      const result = await fileSystem.readTextFile({
        path: '/test/file.txt',
        limit: 10,
        line: 5,
      });

      expect(readFileWithLineAndLimit).toHaveBeenCalledWith({
        path: '/test/file.txt',
        limit: 10,
        line: 5,
      });
      expect(result._meta?.originalLineCount).toBe(100);
    });

    it('should preserve explicit line zero for offset reads', async () => {
      mockRead('line 1', { originalLineCount: 100 });

      await fileSystem.readTextFile({ path: '/test/file.txt', line: 0 });

      expect(readFileWithLineAndLimit).toHaveBeenCalledWith({
        path: '/test/file.txt',
        limit: Infinity,
        line: 0,
      });
    });

    it('should pass maxOutputBytes and return byte-truncation metadata', async () => {
      mockRead('partial', { originalLineCount: 100, truncatedByBytes: true });

      const result = await fileSystem.readTextFile({
        path: '/test/file.txt',
        limit: 10,
        line: 5,
        maxOutputBytes: 128,
      });

      expect(readFileWithLineAndLimit).toHaveBeenCalledWith({
        path: '/test/file.txt',
        limit: 10,
        line: 5,
        maxOutputBytes: 128,
      });
      expect(result._meta?.truncatedByBytes).toBe(true);
    });

    it('should pass cached stats to readFileWithLineAndLimit', async () => {
      const stats = { size: 123 } as import('node:fs').Stats;
      mockRead('line 1');

      await fileSystem.readTextFile({
        path: '/test/file.txt',
        maxOutputBytes: 128,
        stats,
      });

      expect(readFileWithLineAndLimit).toHaveBeenCalledWith({
        path: '/test/file.txt',
        limit: Infinity,
        maxOutputBytes: 128,
        stats,
      });
    });

    // Handle-bound reads no longer route through `readFileWithLineAndLimit`,
    // so asserting the arguments it was called with would test nothing. The
    // behaviour is covered against real files in `read-text-range.test.ts`
    // and at the real boundary in `workspace-file-system.test.ts`; only the
    // argument validation below needs a unit test, and it needs no mock.
    //
    // 日本語
    // ハンドルに紐付いた読み込みは、もう `readFileWithLineAndLimit` を経由しないので、それに渡された引数を検証しても
    // 何もテストしたことにならない。その振る舞いは `read-text-range.test.ts` で実ファイルに対して、
    // `workspace-file-system.test.ts` で実際の境界で検証されている。単体テストが必要なのは下の引数検証だけで、
    // それにはモックが要らない。
    // 【補足】handleRead / cursorRead は、既定値に一部だけ上書きして読み込み要求を作るヘルパー。
    const handleRead = (over: Partial<CoreReadTextFileHandleRequest>) =>
      fileSystem.readTextFileFromHandle({
        fileHandle: {} as import('node:fs/promises').FileHandle,
        fileSize: 300_000,
        limit: 20,
        maxOutputBytes: 262_144,
        maxScanBytes: 8 * 1024 * 1024,
        ...over,
      });
    const cursorRead = (over: Partial<CoreReadTextCursorRequest>) =>
      fileSystem.readTextCursorFromHandle({
        fileHandle: {} as import('node:fs/promises').FileHandle,
        startOffset: 0,
        fileSize: 300_000,
        limit: 20,
        maxOutputBytes: 262_144,
        maxSnapBytes: 8 * 1024 * 1024,
        ...over,
      });

    // 【補足】上限が無限大・0・負の値の読み込み要求は拒否すること。上限なしの読み込みは巨大ファイルでメモリを使い果たす危険がある。
    it.each([
      ['maxOutputBytes', { maxOutputBytes: Number.POSITIVE_INFINITY }],
      ['maxScanBytes', { maxScanBytes: Number.POSITIVE_INFINITY }],
      ['maxOutputBytes', { maxOutputBytes: 0 }],
      ['maxScanBytes', { maxScanBytes: -1 }],
    ])('should reject a handle read with unbounded %s', async (bound, over) => {
      await expect(handleRead(over)).rejects.toThrow(
        new RegExp(`positive finite ${bound}`),
      );
    });

    it.each([
      ['a fractional limit', 2.5],
      ['a zero limit', 0],
      ['a negative limit', -1],
    ])('should reject %s on a handle read', async (_label, limit) => {
      await expect(handleRead({ limit })).rejects.toThrow(
        /positive integer limit or Infinity/,
      );
    });

    it.each([
      ['fileSize', { fileSize: -1 }],
      ['fileSize', { fileSize: 1.5 }],
      ['line', { line: -1 }],
      ['line', { line: 1.5 }],
    ])('should reject invalid handle-bound %s', async (field, over) => {
      await expect(handleRead({ limit: 1, ...over })).rejects.toThrow(
        new RegExp(field),
      );
    });

    it.each([
      ['maxOutputBytes', { maxOutputBytes: Number.POSITIVE_INFINITY }],
      ['maxOutputBytes', { maxOutputBytes: 0 }],
      ['maxSnapBytes', { maxSnapBytes: Number.POSITIVE_INFINITY }],
      ['maxSnapBytes', { maxSnapBytes: 0 }],
    ])('should reject invalid cursor-bound %s', async (bound, over) => {
      await expect(cursorRead(over)).rejects.toThrow(
        new RegExp(`positive finite ${bound}`),
      );
    });

    it.each([
      ['startOffset', { startOffset: -1 }],
      ['startOffset', { startOffset: 1.5 }],
      ['fileSize', { fileSize: -1 }],
      ['fileSize', { fileSize: 1.5 }],
    ])('should reject invalid cursor-bound %s', async (field, over) => {
      await expect(cursorRead(over)).rejects.toThrow(new RegExp(field));
    });

    it.each([2.5, 0, -1])(
      'should reject invalid cursor-bound limit %s',
      async (limit) => {
        await expect(cursorRead({ limit })).rejects.toThrow(
          /positive integer limit/,
        );
      },
    );

    // 【補足】GBK（中国語の文字コード）のファイルは gb18030 として検出され、その情報が _meta で返ること。
    it('should return encoding info for GBK file', async () => {
      mockRead('你好世界', { encoding: 'gb18030' });

      const result = await fileSystem.readTextFile({ path: '/test/gbk.txt' });

      expect(result.content).toBe('你好世界');
      expect(result._meta?.encoding).toBe('gb18030');
      expect(result._meta?.bom).toBe(false);
    });

    it('should propagate readFileWithLineAndLimit errors', async () => {
      const error = new Error('ENOENT: File not found');
      vi.mocked(readFileWithLineAndLimit).mockRejectedValue(error);

      await expect(
        fileSystem.readTextFile({ path: '/test/file.txt' }),
      ).rejects.toThrow('ENOENT: File not found');
    });
  });

  // 【補足】writeTextFile の検証。読み込み時に検出した BOM・エンコーディング・改行コードを _meta として渡すと、
  // それを保ったまま書き戻す（エージェントが編集しても元ファイルの形式を壊さない）。
  describe('writeTextFile', () => {
    it('encodeTextFileContent returns final bytes for UTF-8 and CRLF metadata', () => {
      const encoded = encodeTextFileContent('/test/file.txt', 'a\nb\n', {
        lineEnding: 'crlf',
      });
      expect(encoded.toString('utf8')).toBe('a\r\nb\r\n');
    });

    it('encodeTextFileContent preserves UTF-8 BOM in returned bytes', () => {
      const encoded = encodeTextFileContent('/test/file.txt', 'Hello', {
        bom: true,
      });
      expect(Array.from(encoded.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      expect(encoded.subarray(3).toString('utf8')).toBe('Hello');
    });

    it('should write file content using fs', async () => {
      await expectWrite('/test/file.txt', 'Hello, World!', 'Hello, World!');
    });

    it('should write file with BOM when bom option is true', async () => {
      await write('/test/file.txt', 'Hello, World!', { bom: true });

      // fs.writeFile got a Buffer that starts with the BOM. （fs.writeFile には BOM で始まる Buffer が渡された）
      const buffer = writtenBuffer();
      expect(buffer[0]).toBe(0xef);
      expect(buffer[1]).toBe(0xbb);
      expect(buffer[2]).toBe(0xbf);
    });

    it('should write file without BOM when bom option is false', async () => {
      await expectWrite('/test/file.txt', 'Hello, World!', 'Hello, World!', {
        bom: false,
      });
    });

    it('should not duplicate BOM when content already has BOM character', async () => {
      // Content that includes the BOM character (as readTextFile would return) （BOM 文字を含む内容（readTextFile が返すのと同じ形））
      await write('/test/file.txt', '﻿' + 'Hello', { bom: true });

      // fs.writeFile got a Buffer with exactly one BOM. （fs.writeFile にはちょうど 1 つの BOM を持つ Buffer が渡された）
      const buffer = writtenBuffer();
      // First three bytes should be BOM （先頭 3 バイトは BOM のはず）
      expect(buffer[0]).toBe(0xef);
      expect(buffer[1]).toBe(0xbb);
      expect(buffer[2]).toBe(0xbf);
      // Fourth byte should be 'H' (0x48), not another BOM （4 バイト目は 2 つ目の BOM ではなく H（0x48）のはず）
      expect(buffer[3]).toBe(0x48);
      // Count BOM sequences in the buffer - should be only one （バッファ中の BOM の並びを数える ― 1 つだけのはず）
      let bomCount = 0;
      for (let i = 0; i <= buffer.length - 3; i++) {
        if (
          buffer[i] === 0xef &&
          buffer[i + 1] === 0xbb &&
          buffer[i + 2] === 0xbf
        ) {
          bomCount++;
        }
      }
      expect(bomCount).toBe(1);
    });

    it('should write file with non-UTF-8 encoding using iconv-lite', async () => {
      await write('/test/file.txt', '你好世界', { encoding: 'gbk' });
      // fs.writeFile got an iconv-encoded Buffer. （fs.writeFile には iconv でエンコードされた Buffer が渡された）
      writtenBuffer();
    });

    it('should write file as UTF-8 when encoding is utf-8', async () => {
      await expectWrite('/test/file.txt', 'Hello', 'Hello', {
        encoding: 'utf-8',
      });
    });

    it('should preserve UTF-16LE BOM when writing back a UTF-16LE file', async () => {
      await write('/test/file.txt', 'Hello', {
        encoding: 'utf-16le',
        bom: true,
      });

      // iconv-lite encodes as UTF-16LE; with bom:true the FF FE BOM is
      // prepended, so the first two bytes must be FF FE.
      // iconv-lite は UTF-16LE でエンコードする。bom:true なので FF FE の BOM が先頭に付き、最初の 2 バイトは FF FE のはず。
      const buf = writtenBuffer();
      expect(buf[0]).toBe(0xff);
      expect(buf[1]).toBe(0xfe);
    });

    it('should not add BOM when writing UTF-16LE file without bom flag', async () => {
      await write('/test/file.txt', 'Hello', {
        encoding: 'utf-16le',
        bom: false,
      });

      // No BOM prepended: the raw iconv-encoded buffer is written directly,
      // so the first two bytes should NOT be FF FE (the UTF-16LE BOM).
      // BOM は付けない: iconv でエンコードした生のバッファをそのまま書くので、最初の 2 バイトは FF FE（UTF-16LE の BOM）ではないはず。
      const buf = writtenBuffer();
      expect(!(buf[0] === 0xff && buf[1] === 0xfe)).toBe(true);
    });

    // 【補足】Windows のバッチファイル（.bat/.cmd）は LF 改行だと cmd.exe が誤動作することがあるため、
    // Windows 上では CRLF に変換して書く。既存の CRLF は二重変換しない。他の拡張子や他の OS では変換しない。
    it('should convert LF to CRLF when writing .bat files on Windows', async () => {
      onHost('win32');
      await expectWrite(
        '/test/script.bat',
        '@echo off\necho hello\nexit /b 0\n',
        '@echo off\r\necho hello\r\nexit /b 0\r\n',
      );
    });

    it('should convert LF to CRLF when writing .cmd files on Windows', async () => {
      onHost('win32');
      await expectWrite(
        '/test/script.cmd',
        '@echo off\necho hello\n',
        '@echo off\r\necho hello\r\n',
      );
    });

    it('should not double-convert existing CRLF in .bat files on Windows', async () => {
      onHost('win32');
      await expectWrite(
        '/test/script.bat',
        '@echo off\r\necho hello\r\n',
        '@echo off\r\necho hello\r\n',
      );
    });

    it('should handle mixed line endings in .bat files on Windows', async () => {
      onHost('win32');
      await expectWrite(
        '/test/script.bat',
        'line1\r\nline2\nline3\r\n',
        'line1\r\nline2\r\nline3\r\n',
      );
    });

    it('should be case-insensitive for .BAT extension on Windows', async () => {
      onHost('win32');
      await expectWrite('/test/SCRIPT.BAT', 'echo hello\n', 'echo hello\r\n');
    });

    it('should not convert line endings for non-.bat/.cmd files on Windows', async () => {
      onHost('win32');
      await expectWrite(
        '/test/script.sh',
        '#!/bin/bash\necho hello\n',
        '#!/bin/bash\necho hello\n',
      );
    });

    it('should not convert line endings for .bat files on non-Windows', async () => {
      onHost('darwin');
      await expectWrite(
        '/test/script.bat',
        '@echo off\necho hello\n',
        '@echo off\necho hello\n',
      );
    });
  });

  // 【補足】Windows のコードページが UTF-8 でない環境では、PowerShell（.ps1）が BOM なしの UTF-8 を
  // システムの文字コードとして誤解釈するため、UTF-8 BOM を付ける必要がある。その判定関数の検証。
  // OS とエンコーディングの判定結果はキャッシュされる（resetUtf8BomCache でテストごとにリセット）。
  describe('needsUtf8Bom', () => {
    beforeEach(() => {
      resetUtf8BomCache();
    });

    it('should return true for .ps1 files on Windows with non-UTF-8 code page', () => {
      onHost('win32', 'gbk');
      expect(needsUtf8Bom('/test/script.ps1')).toBe(true);
    });

    it('should return true for .PS1 files (case-insensitive)', () => {
      onHost('win32', 'gbk');
      expect(needsUtf8Bom('/test/SCRIPT.PS1')).toBe(true);
    });

    it('should return false for .ps1 files on Windows with UTF-8 code page', () => {
      onHost('win32', 'utf-8');
      expect(needsUtf8Bom('/test/script.ps1')).toBe(false);
    });

    it('should return false for .ps1 files on non-Windows', () => {
      onHost('darwin');
      expect(needsUtf8Bom('/test/script.ps1')).toBe(false);
    });

    it('should return false for non-.ps1 files on Windows with non-UTF-8 code page', () => {
      onHost('win32', 'gbk');
      expect(needsUtf8Bom('/test/script.sh')).toBe(false);
      expect(needsUtf8Bom('/test/file.txt')).toBe(false);
      expect(needsUtf8Bom('/test/script.bat')).toBe(false);
    });

    it('should cache the platform/encoding check across calls', () => {
      onHost('win32', 'gbk');

      needsUtf8Bom('/test/script.ps1');
      needsUtf8Bom('/test/other.ps1');

      // getSystemEncoding should only be called once due to caching （キャッシュのため getSystemEncoding は 1 回だけ呼ばれるはず）
      expect(mockGetSystemEncoding).toHaveBeenCalledTimes(1);
    });

    it('should treat null system encoding as non-UTF-8', () => {
      onHost('win32', null);
      expect(needsUtf8Bom('/test/script.ps1')).toBe(true);
    });
  });

  // 【補足】改行コードの検出: CRLF が 1 つでもあれば crlf、無ければ lf（空文字や改行なしも lf）。
  describe('detectLineEnding', () => {
    it.each([
      ['should detect CRLF line endings', 'line1\r\nline2\r\n', 'crlf'],
      ['should detect LF line endings', 'line1\nline2\n', 'lf'],
      [
        'should return lf for content with no line endings',
        'single line',
        'lf',
      ],
      ['should return lf for empty content', '', 'lf'],
      [
        'should detect CRLF even in mixed content',
        'line1\r\nline2\nline3',
        'crlf',
      ],
    ])('%s', (_title, content, expected) => {
      expect(detectLineEnding(content)).toBe(expected);
    });
  });

  describe('ensureCrlfLineEndings', () => {
    it.each([
      ['should convert LF to CRLF', 'line1\nline2\n', 'line1\r\nline2\r\n'],
      [
        'should not double-convert existing CRLF',
        'line1\r\nline2\r\n',
        'line1\r\nline2\r\n',
      ],
      [
        'should handle mixed line endings',
        'line1\r\nline2\nline3\r\n',
        'line1\r\nline2\r\nline3\r\n',
      ],
      [
        'should handle content with no line endings',
        'single line',
        'single line',
      ],
    ])('%s', (_title, content, expected) => {
      expect(ensureCrlfLineEndings(content)).toBe(expected);
    });
  });

  // 【補足】_meta.lineEnding に 'crlf' を指定すれば、OS や拡張子に関係なく CRLF で書くこと（元ファイルの改行コードの保持）。
  describe('writeTextFile with lineEnding preservation', () => {
    it('should convert LF to CRLF when lineEnding is crlf', async () => {
      await expectWrite(
        '/test/file.txt',
        'line1\nline2\n',
        'line1\r\nline2\r\n',
        {
          lineEnding: 'crlf',
        },
      );
    });

    it('should not convert line endings when lineEnding is lf', async () => {
      await expectWrite('/test/file.txt', 'line1\nline2\n', 'line1\nline2\n', {
        lineEnding: 'lf',
      });
    });

    it('should not convert line endings when lineEnding is not specified', async () => {
      await expectWrite('/test/file.txt', 'line1\nline2\n', 'line1\nline2\n');
    });

    it('should preserve CRLF for non-bat files on non-Windows when lineEnding is crlf', async () => {
      onHost('linux');
      await expectWrite(
        '/test/file.cs',
        'using System;\nclass Foo {}\n',
        'using System;\r\nclass Foo {}\r\n',
        { lineEnding: 'crlf' },
      );
    });
  });

  describe('readTextFile with lineEnding detection', () => {
    it('should detect CRLF line ending in file content', async () => {
      mockRead('line1\r\nline2\r\n', { originalLineCount: 3 });
      const result = await fileSystem.readTextFile({ path: '/test/file.txt' });
      expect(result._meta?.lineEnding).toBe('crlf');
    });

    it('should detect LF line ending in file content', async () => {
      mockRead('line1\nline2\n', { originalLineCount: 3 });
      const result = await fileSystem.readTextFile({ path: '/test/file.txt' });
      expect(result._meta?.lineEnding).toBe('lf');
    });
  });
});
