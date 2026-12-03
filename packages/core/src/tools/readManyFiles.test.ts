/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: readManyFiles()（readManyFiles.ts）の単体テスト。
// readManyFiles はプロンプト内の `@path` 添付（packages/cli/src/ui/hooks/atCommandProcessor.ts）や
// ACP セッション（packages/cli/src/acp-integration/session/Session.ts）から呼ばれ、複数のファイル/ディレクトリを
// 読み込んで LLM に渡す Part 配列（contentParts）と、ファイルごとの結果一覧（files）を返す。
// 実ファイルを一時ディレクトリに作って検証する。主な観点:
//   1. テキスト/画像/ノートブック/PDF/バイナリ/ディレクトリそれぞれの読み込み結果と切り詰め
//   2. validatedPathIdentities（承認時に記録した dev/ino のファイル同一性）による TOCTOU 対策:
//      承認後〜読み込みの間にファイルが差し替えられたら読まない、または承認済みハンドルから読む
//   3. 1 ファイルの失敗で他ファイルを巻き込まず、エラーをファイル単位で表に出すこと
//   4. 読んだファイルを FileReadCache に記録し、後続の Edit/WriteFile の「事前読み込み必須」チェックを満たすこと
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import * as nodeFs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import type { Part, PartListUnion } from '@google/genai';
import { readManyFiles } from './readManyFiles.js';
import type { ReadManyFilesOptions } from './readManyFiles.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { checkPriorRead } from './priorReadEnforcement.js';
import { getPDFPageCount, isPdftotextAvailable } from '../utils/pdf.js';

// 【補足】PDF のページ数取得と pdftotext コマンドの有無だけモック化する（外部コマンドに依存しないため）。
vi.mock('../utils/pdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/pdf.js')>();
  return {
    ...actual,
    getPDFPageCount: vi.fn(),
    isPdftotextAvailable: vi.fn(),
  };
});

const mockGetPDFPageCount = vi.mocked(getPDFPageCount);
const mockIsPdftotextAvailable = vi.mocked(isPdftotextAvailable);

/** Helper to convert PartListUnion to string for test assertions （テストで文字列として検証できるよう、PartListUnion（文字列・Part・それらの配列のいずれか）を 1 本の文字列に変換するヘルパー） */
function contentToString(parts: PartListUnion): string {
  if (typeof parts === 'string') {
    return parts;
  }
  if (Array.isArray(parts)) {
    return parts
      .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
      .join('');
  }
  return JSON.stringify(parts);
}

// 【補足】Part 配列から inlineData（画像などのバイナリを base64 で埋め込んだ Part）を探す。
// `(part): part is Part => ...` は型ガード（type guard）で、true を返した要素を Part 型として扱える。
function findInlineDataPart(parts: PartListUnion): Part | undefined {
  if (!Array.isArray(parts)) return undefined;
  return parts.find(
    (part): part is Part =>
      typeof part === 'object' && part !== null && 'inlineData' in part,
  );
}

describe('readManyFiles', () => {
  let tempRootDir: string;

  // Helper to create mock config; `overrides` replace individual methods.
  // 偽の Config を作るヘルパー。`overrides` で個々のメソッドを差し替えられる。
  // 【補足】切り詰め上限は 1000 行 / 2500 文字、モデルは画像非対応（modalities: {}）という設定。
  const createMockConfig = (rootDir: string, overrides: object = {}): Config =>
    ({
      getFileService: () => new FileDiscoveryService(rootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getTruncateToolOutputLines: () => 1000,
      getTruncateToolOutputThreshold: () => 2500,
      getFileSystemService: () => new StandardFileSystemService(),
      getContentGeneratorConfig: () => ({ modalities: {} }),
      getModel: () => 'text-only-model',
      ...overrides,
    }) as unknown as Config;

  // Variant of createMockConfig wired to a live FileReadCache so the
  // prior-read enforcement path (issue #6289) can be exercised end-to-end.
  // createMockConfig の変種で、本物の FileReadCache を接続している。これにより「事前読み込み必須」
  // （prior-read enforcement）の経路（issue #6289）を端から端まで検証できる。
  const createMockConfigWithCache = (
    rootDir: string,
    cache: FileReadCache,
    fileReadCacheDisabled = false,
    overrides: object = {},
  ): Config =>
    createMockConfig(rootDir, {
      getFileReadCache: () => cache,
      getFileReadCacheDisabled: () => fileReadCacheDisabled,
      ...overrides,
    });
  // 【補足】ファイルシステムサービスだけを差し替える overrides を作る小さなヘルパー。
  const withFs = (fileSystemService: unknown) => ({
    getFileSystemService: () => fileSystemService,
  });

  // Runs readManyFiles (default mock config unless given) and flattens parts.
  // readManyFiles を実行し（config 省略時は既定の偽 Config）、Part を文字列に平坦化して返す。
  async function read(
    options: ReadManyFilesOptions | string[],
    config = createMockConfig(tempRootDir),
  ) {
    const result = await readManyFiles(
      config,
      Array.isArray(options) ? { paths: options } : options,
    );
    return { result, content: contentToString(result.contentParts) };
  }

  // The identity map a caller builds after validating `absolutePath`.
  // 呼び出し側が `absolutePath` を検証（承認）した後に作る、同一性マップ（パス → {dev, ino}）。
  // 【補足】dev（デバイス番号）と ino（inode 番号）の組はファイル実体を一意に表す。パスが同じでも
  // 差し替えられれば ino が変わるので、承認後のすり替え（TOCTOU 攻撃）を検出できる。pinNow は現在の stat から作る版。
  const pin = (absolutePath: string, stats: { dev: number; ino: number }) =>
    new Map([[absolutePath, { dev: stats.dev, ino: stats.ino }]]);
  const pinNow = async (absolutePath: string) =>
    pin(absolutePath, await fs.stat(absolutePath));

  // 【補足】一時ルート配下にファイルを作り、中身を「Content of <ファイル名>」にする。相対・絶対パスを返す。
  async function createTestFile(
    ...pathSegments: string[]
  ): Promise<{ relativePath: string; absolutePath: string }> {
    const relativePath = path.join(...pathSegments);
    const absolutePath = path.join(tempRootDir, relativePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, `Content of ${pathSegments.at(-1)}`);
    return { relativePath, absolutePath };
  }

  // Writes `data` at `relativePath` under the temp root; returns its path.
  // 一時ルート配下の `relativePath` に `data` を書き込み、そのパスを返す。
  async function writeRaw(relativePath: string, data: string | Buffer) {
    const absolutePath = path.join(tempRootDir, relativePath);
    await fs.writeFile(absolutePath, data);
    return absolutePath;
  }

  // Writes a real 20x10 PNG at `relativePath`; returns its path.
  // `relativePath` に本物の 20x10 の PNG を書き込み、そのパスを返す（sharp ライブラリで生成）。
  async function writePng(relativePath: string) {
    const absolutePath = path.join(tempRootDir, relativePath);
    await sharp({
      create: { width: 20, height: 10, channels: 3, background: '#306090' },
    })
      .png()
      .toFile(absolutePath);
    return absolutePath;
  }

  // Just the PNG signature: an image the pipeline cannot decode.
  // PNG のシグネチャ（先頭 8 バイト）だけ: 画像処理パイプラインがデコードできない画像。
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  // Reads `copies` references to a file pinned with ino 0 while the
  // filesystem (path and handle stats) reports ino 0 for it.
  // ino 0 で固定（pin）したファイルへの参照を `copies` 個読む。その間ファイルシステム
  // （パスの stat とハンドルの stat の両方）は、そのファイルの ino を 0 と報告する。
  // 【補足】ino 0 は一部のファイルシステム（ネットワーク FS など）で inode が使えないことを表す。
  // その場合は同一性を検証できないので、読まずにエラーを出すべき。vi.spyOn で fs.stat / fs.open を
  // 一時的に差し替え、Object.defineProperty で ino を 0 に書き換えている。finally で元に戻す。
  async function readZeroInode(name: string, copies: number) {
    const { relativePath, absolutePath } = await createTestFile(name);
    const approvedStats = await fs.stat(absolutePath);
    const originalStat = fs.stat.bind(fs);
    const originalOpen = fs.open.bind(fs);
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
      const stats = await originalStat(...args);
      if (String(args[0]) === absolutePath) {
        Object.defineProperty(stats, 'ino', { value: 0 });
      }
      return stats;
    });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const originalHandleStat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async () => {
        const stats = await originalHandleStat();
        Object.defineProperty(stats, 'ino', { value: 0 });
        return stats;
      });
      return handle;
    });
    try {
      return await read({
        paths: Array(copies).fill(relativePath),
        validatedPathIdentities: new Map([
          [absolutePath, { dev: approvedStats.dev, ino: 0 }],
        ]),
      });
    } finally {
      statSpy.mockRestore();
      openSpy.mockRestore();
    }
  }

  // 【補足】各テストの前に PDF モックを初期化し、新しい一時ディレクトリを作る（realpath で実パス化）。
  beforeEach(async () => {
    mockGetPDFPageCount.mockReset();
    mockGetPDFPageCount.mockResolvedValue(null);
    mockIsPdftotextAvailable.mockReset();
    mockIsPdftotextAvailable.mockResolvedValue(true);
    tempRootDir = nodeFs.realpathSync(
      await fs.mkdtemp(path.join(os.tmpdir(), 'read-many-files-test-')),
    );
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
  });

  // 【補足】ファイル読み込みの基本動作と、承認済みファイル同一性（validatedPathIdentities）を使った安全な読み込み。
  describe('file reading', () => {
    it('should read a single file', async () => {
      await createTestFile('file1.txt');

      const { content } = await read(['file1.txt']);

      expect(content).toContain('--- Content from referenced files ---');
      expect(content).toContain('Content from');
      expect(content).toContain('file1.txt');
      expect(content).toContain('Content of file1.txt');
      expect(content).toContain('--- End of content ---');
    });

    // 【補足】displayPaths を渡すと、出力上のパス表記を実パスではなく表示用の別名にする。
    it('uses display paths for canonical reads', async () => {
      const { absolutePath } = await createTestFile('target.txt');

      const { result, content } = await read({
        paths: [absolutePath],
        displayPaths: new Map([[absolutePath, 'alias.txt']]),
      });

      expect(content).toContain('Content from alias.txt');
      expect(content).not.toContain(`Content from ${absolutePath}`);
      expect(result.files[0]!.filePath).toBe('alias.txt');
    });

    it('should read multiple files', async () => {
      await createTestFile('file1.txt');
      await createTestFile('file2.txt');

      const { content } = await read(['file1.txt', 'file2.txt']);

      expect(content).toContain('--- Content from referenced files ---');
      expect(content).toContain('Content of file1.txt');
      expect(content).toContain('Content of file2.txt');
      expect(content).toContain('--- End of content ---');
    });

    // 【補足】承認後にファイルを別物へ差し替えた（rename して新規作成＝ino が変わる）場合、読まずに結果から除外する。
    it('drops a validated path when its file identity changes before reading', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const validatedPathIdentities = await pinNow(absolutePath);
      await fs.rename(absolutePath, `${absolutePath}.original`);
      await fs.writeFile(absolutePath, 'replacement secret');

      const { result, content } = await read({
        paths: [relativePath],
        validatedPathIdentities,
      });

      expect(content).not.toContain('replacement secret');
      expect(result.files).toHaveLength(0);
    });

    // 【補足】ino が 0 で同一性を検証できない場合は、内容を出さずにエラーを表示する。同じパスが 2 回でもエラーは 1 回。
    it('surfaces an error when validated inode identity is unverifiable', async () => {
      const { result, content } = await readZeroInode('zero-inode.txt', 1);

      expect(content).not.toContain('Content of zero-inode.txt');
      expect(content).toContain(
        'Validated file identity is unavailable on this filesystem',
      );
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.error).toContain(
        'Validated file identity is unavailable on this filesystem',
      );
    });

    it('deduplicates unverifiable validated inode errors for repeated paths', async () => {
      const { result, content } = await readZeroInode(
        'zero-inode-duplicate.txt',
        2,
      );

      expect(content).not.toContain('Content of zero-inode-duplicate.txt');
      expect(
        content.match(/Validated file identity is unavailable/g),
      ).toHaveLength(1);
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.error).toContain(
        'Validated file identity is unavailable',
      );
    });

    // 【補足】同一性マップに該当パスが無い（別のパスだけ承認されている）なら、読まない。
    it('drops a validated read when the identity map has no matching path key', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const approvedStats = await fs.stat(absolutePath);

      const { result, content } = await read({
        paths: [relativePath],
        validatedPathIdentities: pin(
          path.join(tempRootDir, 'other.txt'),
          approvedStats,
        ),
      });

      expect(content).not.toContain('Content of approved.txt');
      expect(result.files).toHaveLength(0);
    });

    // 【補足】ABA 差し替え: 読み込みの最中にパスをワークスペース外の秘密ファイルへのシンボリックリンクにすり替え、
    // 読んだ後に元に戻す。実装は承認済みのファイルハンドル（既に開いた実体）から読むので、秘密は漏れない。
    it('reads a validated file from its approved handle during an ABA path swap', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const validatedPathIdentities = await pinNow(absolutePath);
      const backupPath = `${absolutePath}.approved`;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'read-many-files-outside-'),
      );
      const outsidePath = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outsidePath, 'outside secret');
      const fileSystemService = new StandardFileSystemService();
      const readTextFileFromHandle =
        fileSystemService.readTextFileFromHandle.bind(fileSystemService);
      vi.spyOn(fileSystemService, 'readTextFileFromHandle').mockImplementation(
        async (options) => {
          await fs.rename(absolutePath, backupPath);
          await fs.symlink(outsidePath, absolutePath);
          try {
            return await readTextFileFromHandle(options);
          } finally {
            await fs.unlink(absolutePath);
            await fs.rename(backupPath, absolutePath);
          }
        },
      );

      try {
        const { content } = await read(
          { paths: [relativePath], validatedPathIdentities },
          createMockConfig(tempRootDir, withFs(fileSystemService)),
        );

        expect(content).toContain('Content of approved.txt');
        expect(content).not.toContain('outside secret');
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】11MB の大きなテキストでも、承認済みハンドルから上限付きで読み（切り詰めて表示）、
    // 一時ディレクトリへのスナップショットコピー（qwen-validated-read-）もパス経由の readTextFile も使わない。
    it('reads validated large text through a bounded handle without snapshotting', async () => {
      const line = `${'x'.repeat(20)}\n`;
      const absolutePath = await writeRaw(
        'large-approved.log',
        line.repeat(Math.ceil((11 * 1024 * 1024) / line.length)),
      );
      const validatedPathIdentities = await pinNow(absolutePath);
      const fileSystemService = new StandardFileSystemService();
      const readTextFileSpy = vi.spyOn(fileSystemService, 'readTextFile');
      const readTextFileFromHandleSpy = vi.spyOn(
        fileSystemService,
        'readTextFileFromHandle',
      );
      const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');

      try {
        const { result, content } = await read(
          { paths: ['large-approved.log'], validatedPathIdentities },
          createMockConfig(tempRootDir, withFs(fileSystemService)),
        );

        expect(content).toContain('Showing lines 1-');
        expect(content).toContain('... [truncated]');
        expect(result.files).toHaveLength(1);
        expect(result.files[0]!.error).toBeUndefined();
        expect(readTextFileFromHandleSpy).toHaveBeenCalled();
        expect(readTextFileSpy).not.toHaveBeenCalled();
        expect(mkdtempSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen-validated-read-'),
        );
      } finally {
        readTextFileSpy.mockRestore();
        readTextFileFromHandleSpy.mockRestore();
        mkdtempSpy.mockRestore();
      }
    });

    // 【補足】拡張子は .png でも中身がテキストなら、固定したハンドルからテキストとして読む。
    it('reads validated text behind an image extension through the pinned handle', async () => {
      const jsonContent = '{"json": true}';
      const absolutePath = await writeRaw(
        'validated-screenshot.png',
        jsonContent,
      );
      const validatedPathIdentities = await pinNow(absolutePath);
      const fileSystemService = new StandardFileSystemService();
      const readTextFileFromHandleSpy = vi.spyOn(
        fileSystemService,
        'readTextFileFromHandle',
      );
      const mkdtempSpy = vi.spyOn(fs, 'mkdtemp');

      try {
        const { result } = await read(
          { paths: ['validated-screenshot.png'], validatedPathIdentities },
          createMockConfig(tempRootDir, withFs(fileSystemService)),
        );

        expect(result.files).toHaveLength(1);
        expect(result.files[0]!.content).toBe(jsonContent);
        expect(result.files[0]!.error).toBeUndefined();
        expect(readTextFileFromHandleSpy).toHaveBeenCalled();
        expect(mkdtempSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen-validated-read-'),
        );
      } finally {
        readTextFileFromHandleSpy.mockRestore();
        mkdtempSpy.mockRestore();
      }
    });

    // 【補足】切り詰め閾値が無限大（無効）のとき、出力上限は MAX_SAFE_INTEGER、走査上限は承認時のファイルサイズになる。
    it('reads validated text through a handle when truncation is disabled', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const approvedStats = await fs.stat(absolutePath);
      const fileSystemService = new StandardFileSystemService();
      const readTextFileFromHandleSpy = vi.spyOn(
        fileSystemService,
        'readTextFileFromHandle',
      );

      const { content } = await read(
        {
          paths: [relativePath],
          validatedPathIdentities: pin(absolutePath, approvedStats),
        },
        createMockConfig(tempRootDir, {
          getTruncateToolOutputThreshold: () => Number.POSITIVE_INFINITY,
          ...withFs(fileSystemService),
        }),
      );

      expect(content).toContain('Content of approved.txt');
      expect(readTextFileFromHandleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          maxOutputBytes: Number.MAX_SAFE_INTEGER,
          maxScanBytes: approvedStats.size,
        }),
      );
    });

    // 【補足】一方のファイルを開くと EACCES（権限なし）になっても、もう一方は正常に読み、エラーはファイル単位で返す。
    it('keeps sibling files when one validated text file fails to open', async () => {
      const good = await createTestFile('good.txt');
      const bad = await createTestFile('bad.txt');
      const validatedPathIdentities = new Map([
        ...(await pinNow(good.absolutePath)),
        ...(await pinNow(bad.absolutePath)),
      ]);
      const fileSystemService = new StandardFileSystemService();
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (...args) => {
          if (String(args[0]) === bad.absolutePath) {
            const err: NodeJS.ErrnoException = new Error(
              'EACCES: permission denied',
            );
            err.code = 'EACCES';
            throw err;
          }
          return originalOpen(...args);
        });

      try {
        const { result, content: text } = await read(
          {
            paths: [good.relativePath, bad.relativePath],
            validatedPathIdentities,
          },
          createMockConfig(tempRootDir, withFs(fileSystemService)),
        );

        expect(text).toContain('Content of good.txt');
        expect(text).toContain('Error reading');
        expect(text).toContain('EACCES');
        expect(result.files).toHaveLength(2);
        expect(result.files[0]!.error).toBeUndefined();
        expect(result.files[1]!.error).toContain('EACCES');
        expect(result.error).toBeUndefined();
      } finally {
        openSpy.mockRestore();
      }
    });

    // A custom (e.g. IDE) file system that serves an unsaved buffer.
    // 未保存のバッファを返すカスタムのファイルシステム（例: IDE 連携）。
    // 【補足】IDE 連携時は、ディスク上ではなくエディタ上の未保存内容を返す FileSystemService が使われる。
    const customFs = (readTextFile: () => Promise<unknown>) => ({
      getFileSystemService: () => ({
        readTextFile,
        writeTextFile: vi.fn(),
        findFiles: vi.fn(),
      }),
    });
    const unsavedBuffer = () => ({
      content: 'unsaved buffer',
      _meta: { originalLineCount: 1, originalLineCountExact: true },
    });

    // 【補足】カスタム FS ではハンドルを使えないので、元のパスで readTextFile を呼ぶ。
    it('keeps validated text reads on custom file systems on the original path', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const validatedPathIdentities = await pinNow(absolutePath);
      const readTextFile = vi.fn(async () => unsavedBuffer());

      const { content } = await read(
        { paths: [relativePath], validatedPathIdentities },
        createMockConfig(tempRootDir, customFs(readTextFile)),
      );

      expect(readTextFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: absolutePath }),
      );
      expect(content).toContain('unsaved buffer');
    });

    // 【補足】カスタム FS での読み込み中にファイルが差し替えられたら結果を捨て、FileReadCache にも記録しない
    // （記録すると、読んでいないファイルの編集が許可されてしまう）。
    it('does not cache a validated custom-fs read dropped after identity drift', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('approved.txt');
      const backupPath = `${absolutePath}.approved`;
      const validatedPathIdentities = await pinNow(absolutePath);
      const cache = new FileReadCache();
      const readTextFile = vi.fn(async () => {
        await fs.rename(absolutePath, backupPath);
        await fs.writeFile(absolutePath, 'replacement secret');
        return unsavedBuffer();
      });

      try {
        const { result, content } = await read(
          { paths: [relativePath], validatedPathIdentities },
          createMockConfigWithCache(
            tempRootDir,
            cache,
            false,
            customFs(readTextFile),
          ),
        );

        expect(content).not.toContain('unsaved buffer');
        expect(content).not.toContain('replacement secret');
        expect(result.files).toHaveLength(0);
        expect(cache.size()).toBe(0);
        const decision = await checkPriorRead(cache, absolutePath, 'editing');
        expect(decision.ok).toBe(false);
      } finally {
        await fs.unlink(absolutePath).catch(() => {});
        await fs.rename(backupPath, absolutePath).catch(() => {});
      }
    });

    // 【補足】承認なしの大きなテキストも、サイズエラーにせず先頭だけ切り詰めて含める。
    it('should include truncated large text files instead of reporting a size error', async () => {
      const absolutePath = await writeRaw(
        'large.log',
        'x'.repeat(11 * 1024 * 1024),
      );

      const { result, content } = await read(['large.log']);

      expect(content).toContain('Showing lines 1-1 of at least 1 total lines');
      expect(content).toContain('... [truncated]');
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.error).toBeUndefined();
      expect(result.files[0]!.filePath).toBe(absolutePath);
    });

    // 【補足】巨大な Jupyter ノートブック（.ipynb）は行範囲を持たない形式だが、残りのセルを切り詰めて含める。
    it('should include truncated notebooks that do not expose text line ranges', async () => {
      const cells = Array.from({ length: 30 }, (_, index) => ({
        cell_type: 'code',
        id: `large-cell-${index}`,
        source: [`value_${index} = "${'x'.repeat(4500)}"`],
        metadata: {},
        outputs: [],
      }));
      const absolutePath = await writeRaw(
        'large.ipynb',
        JSON.stringify({ cells, metadata: {} }),
      );

      const { result, content } = await read(['large.ipynb']);

      expect(content).toContain('Jupyter Notebook');
      expect(content).toContain('remaining cells truncated');
      expect(content).not.toContain(
        'No files matching the criteria were found',
      );
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.filePath).toBe(absolutePath);
    });

    // 【補足】デコードできる画像は、ブリッジ受け渡しフラグ（preserveUnsupportedImageForBridge）があっても
    // 概要パイプラインで JPEG に変換して inlineData として渡し、直前に「Content from <パス>」と画像概要の Text Part を置く。
    it('renders canonical images through the overview pipeline even when the bridge handoff flag is set', async () => {
      const absolutePath = await writePng('screenshot.png');

      const { result } = await read({
        paths: ['screenshot.png'],
        preserveUnsupportedImageForBridge: true,
      });

      const imagePart = findInlineDataPart(result.contentParts);
      expect(imagePart).toBeDefined();
      expect(
        (imagePart as { inlineData: { mimeType: string; data: string } })
          .inlineData,
      ).toMatchObject({
        mimeType: 'image/jpeg',
        data: expect.any(String),
        displayName: 'screenshot.png',
      });
      const parts = result.contentParts as Part[];
      const imageIndex = parts.indexOf(imagePart!);
      expect(parts[imageIndex - 2]?.text).toBe(
        `\nContent from ${absolutePath}:\n`,
      );
      expect(parts[imageIndex - 1]?.text).toContain(
        'Image overview: 20x10; oriented source: 20x10',
      );
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.content).toEqual([
        parts[imageIndex - 1],
        imagePart,
      ]);
    });

    it('reads a validated image from its approved snapshot during a path swap', async () => {
      const absolutePath = await writePng('approved.png');
      const validatedPathIdentities = await pinNow(absolutePath);
      const backupPath = `${absolutePath}.approved`;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'read-many-files-outside-'),
      );
      const outsidePath = path.join(outsideDir, 'secret.png');
      await fs.writeFile(outsidePath, Buffer.from('outside secret'));
      const readFile = fs.readFile.bind(fs);
      let swappedAfterSnapshotRead = false;
      const readFileSpy = vi
        .spyOn(fs, 'readFile')
        .mockImplementation(async (file, options) => {
          const result = await readFile(file, options);
          // The first snapshot read proves the descriptor is already bound to
          // the approved inode before the visible path is swapped.
          // 最初のスナップショット読み込みは、見えているパスが差し替えられる前に、
          // ディスクリプタが既に承認済みの inode に結び付いていることを示す。
          // 【補足】画像は承認済みハンドルから一時ファイル（qwen-validated-read-）にコピーして処理する。
          // そのコピー読み込みの後でパスをすり替えても、外部の秘密は読まれないことを確認する。
          if (String(file).includes('qwen-validated-read-')) {
            swappedAfterSnapshotRead = true;
            await fs.rename(absolutePath, backupPath);
            await fs.symlink(outsidePath, absolutePath);
          }
          return result;
        });

      try {
        const { result, content } = await read({
          paths: ['approved.png'],
          preserveUnsupportedImageForBridge: true,
          validatedPathIdentities,
        });

        expect(findInlineDataPart(result.contentParts)).toBeDefined();
        expect(swappedAfterSnapshotRead).toBe(true);
        expect(content).not.toContain('outside secret');
      } finally {
        readFileSpy.mockRestore();
        await fs.rm(absolutePath, { force: true });
        await fs.rename(backupPath, absolutePath).catch(() => undefined);
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】ディレクトリ一覧の作成中（gitignore 判定のタイミング）にディレクトリを差し替えた場合、
    // 読み込み後の同一性確認で不一致を検出して結果から除外する。
    it('drops a validated directory when its identity changes after reading', async () => {
      const relativePath = 'approved-dir';
      const absolutePath = path.join(tempRootDir, relativePath);
      const backupPath = `${absolutePath}.approved`;
      const visiblePath = path.join(absolutePath, 'visible.txt');
      await fs.mkdir(absolutePath);
      await fs.writeFile(visiblePath, 'visible');
      const validatedPathIdentities = await pinNow(absolutePath);
      const fileService = new FileDiscoveryService(tempRootDir);
      let swapped = false;
      const ignoreSpy = vi
        .spyOn(fileService, 'shouldGitIgnoreFile')
        .mockImplementation((file) => {
          if (file === visiblePath && !swapped) {
            nodeFs.renameSync(absolutePath, backupPath);
            nodeFs.mkdirSync(absolutePath);
            swapped = true;
          }
          return false;
        });

      try {
        const { result, content } = await read(
          { paths: [relativePath], validatedPathIdentities },
          createMockConfig(tempRootDir, { getFileService: () => fileService }),
        );

        expect(swapped).toBe(true);
        expect(content).not.toContain('visible.txt');
        expect(result.files).toHaveLength(0);
      } finally {
        ignoreSpy.mockRestore();
        if (swapped) {
          await fs.rm(absolutePath, { recursive: true, force: true });
          await fs.rename(backupPath, absolutePath);
        }
      }
    });

    // 【補足】スナップショットのコピー中に元ファイルが追記されて大きくなったら（承認時のサイズと不一致）、結果を捨てる。
    it('drops a validated snapshot when the source grows during copying', async () => {
      const absolutePath = await writeRaw(
        'approved.bin',
        Buffer.alloc(8, 0x01),
      );
      const approvedStats = await fs.stat(absolutePath);
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] === absolutePath) {
            const originalRead = handle.read.bind(handle);
            let appended = false;
            vi.spyOn(handle, 'read').mockImplementation((async (
              buffer: NodeJS.ArrayBufferView,
              offset?: number | null,
              length?: number | null,
              position?: number | null,
            ) => {
              if (!appended && position === approvedStats.size) {
                appended = true;
                await fs.appendFile(absolutePath, Buffer.from([0x02]));
              }
              return originalRead(buffer, offset, length, position);
            }) as typeof handle.read);
          }
          return handle;
        });

      try {
        const { result, content } = await read({
          paths: ['approved.bin'],
          validatedPathIdentities: pin(absolutePath, approvedStats),
        });

        expect(result.files).toHaveLength(0);
        expect(content).not.toContain('approved.bin');
      } finally {
        openSpy.mockRestore();
      }
    });

    // 【補足】デコードできない画像は、ブリッジフラグが無ければ inlineData にせず「Unsupported image file」と伝える。
    it('skips unsupported images when the bridge handoff flag is absent', async () => {
      await writeRaw('screenshot.png', Buffer.from(PNG_SIGNATURE));

      const { result, content } = await read(['screenshot.png']);

      expect(findInlineDataPart(result.contentParts)).toBeUndefined();
      expect(content).toContain('Unsupported image file');
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.content).toContain('Unsupported image file');
    });

    // 【補足】拡張子に関係なく、中身がテキストならテキストとして読む（拡張子だけで画像と決めつけない）。
    it.each([
      { extension: 'png' },
      { extension: 'jpg' },
      { extension: 'gif' },
      { extension: 'webp' },
    ])(
      'reads text content behind a .$extension extension as text',
      async ({ extension }) => {
        const jsonContent = '{"json": true}';
        await writeRaw(`screenshot.${extension}`, Buffer.from(jsonContent));

        const { result, content } = await read([`screenshot.${extension}`]);

        expect(findInlineDataPart(result.contentParts)).toBeUndefined();
        expect(content).toContain('json');
        expect(result.files).toHaveLength(1);
        expect(result.files[0]!.content).toBe(jsonContent);
        expect(result.files[0]!.error).toBeUndefined();
      },
    );

    // 【補足】大きな PDF（31 ページ）は抽出テキストを丸ごと入れず、「pages パラメータで読んで」という短い参照だけを返す。
    // pdftotext は呼ばない。キャッシュには記録するが、内容を全部渡していないので cacheable は false。
    it('references large PDFs instead of inlining extracted text for @ attachments', async () => {
      const absolutePath = await writeRaw(
        'paper.pdf',
        Buffer.alloc(2 * 1024 * 1024),
      );
      mockGetPDFPageCount.mockResolvedValueOnce(31);
      const cache = new FileReadCache();

      const { result, content } = await read(
        ['paper.pdf'],
        createMockConfigWithCache(tempRootDir, cache),
      );

      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.error).toBeUndefined();
      expect(result.files[0]!.content).toContain('PDF "paper.pdf"');
      expect(content).toContain("Use the 'pages' parameter");
      expect(content.length).toBeLessThan(1000);
      expect(mockGetPDFPageCount).toHaveBeenCalledTimes(1);
      expect(mockGetPDFPageCount).toHaveBeenCalledWith(absolutePath, undefined);
      expect(mockIsPdftotextAvailable).not.toHaveBeenCalled();

      const status = cache.check(nodeFs.statSync(absolutePath));
      expect(status.state).toBe('fresh');
      if (status.state === 'fresh') {
        expect(status.entry.lastReadCacheable).toBe(false);
      }
    });

    it('should return message when no files found', async () => {
      const { content } = await read(['nonexistent.txt']);
      expect(content).toContain('No files matching the criteria were found');
    });
  });

  // 【補足】ディレクトリを指定した場合は中身ではなくフォルダ構造（ツリー）を返す。
  describe('directory handling', () => {
    it('should return directory structure when path is a directory', async () => {
      await createTestFile('mydir', 'file1.txt');
      await createTestFile('mydir', 'file2.txt');

      const { content } = await read(['mydir']);

      expect(content).toContain('--- Content from referenced files ---');
      expect(content).toContain('Content from');
      expect(content).toContain('mydir');
      expect(content).toContain('file1.txt');
      expect(content).toContain('file2.txt');
      // Should NOT contain the file contents, just the structure
      // ファイルの中身は含めず、構造だけを含めるべき
      expect(content).not.toContain('Content of file1.txt');
    });

    // 【補足】中断済みの AbortSignal を渡すと、エラーメッセージにせず例外として伝播する（呼び出し側がキャンセルを判別できるように）。
    it('should propagate aborts before reading a directory', async () => {
      await createTestFile('mydir', 'file1.txt');
      const controller = new AbortController();
      controller.abort();

      await expect(
        read({ paths: ['mydir'], signal: controller.signal }),
      ).rejects.toThrow(/abort/i);
    });

    it('should handle directory with trailing slash', async () => {
      await createTestFile('mydir', 'file1.txt');

      const { content } = await read(['mydir/']);

      expect(content).toContain('Content from');
      expect(content).toContain('mydir');
    });

    it('should handle empty directory', async () => {
      await fs.mkdir(path.join(tempRootDir, 'emptydir'), { recursive: true });

      const { content } = await read(['emptydir']);

      expect(content).toContain('Content from');
      expect(content).toContain('emptydir');
    });
  });

  describe('mixed files and directories', () => {
    it('should handle mix of files and directories', async () => {
      await createTestFile('file.txt');
      await createTestFile('mydir', 'nested.txt');

      const { content } = await read(['file.txt', 'mydir']);

      expect(content).toContain('--- Content from referenced files ---');
      // File content should be present
      // ファイルの中身が含まれているべき
      expect(content).toContain('Content of file.txt');
      // Directory structure should be present
      // ディレクトリ構造が含まれているべき
      expect(content).toContain('Content from');
      expect(content).toContain('mydir');
      expect(content).toContain('nested.txt');
    });
  });

  describe('edge cases', () => {
    it('should handle paths with special characters', async () => {
      await createTestFile('dir-with-dash', 'file.txt');

      const { content } = await read(['dir-with-dash']);

      expect(content).toContain('Content from');
      expect(content).toContain('dir-with-dash');
    });

    it('should allow directories outside project root', async () => {
      // Create a directory outside the workspace
      // ワークスペース外にディレクトリを作る
      // 【補足】readManyFiles 自体はワークスペース境界を強制しない（許可判断は呼び出し側の責務）。
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'outside-workspace-'),
      );
      await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'secret');

      const { content } = await read([outsideDir]);

      // Should include the outside directory listing
      // ワークスペース外のディレクトリ一覧が含まれているべき
      expect(content).toContain('secret.txt');

      await fs.rm(outsideDir, { recursive: true, force: true });
    });
  });

  // 【補足】戻り値の files 配列（ファイルごとのパス・ディレクトリかどうか・内容・エラー）の検証。
  // CLI 側はこの配列を使って、添付ごとの成功/失敗を表示する。
  describe('files array', () => {
    it('should populate files array for single file', async () => {
      const { absolutePath } = await createTestFile('file1.txt');

      const { result } = await read(['file1.txt']);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].filePath).toBe(absolutePath);
      expect(result.files[0].isDirectory).toBe(false);
      expect(result.files[0].content).toContain('Content of file1.txt');
    });

    it('should populate files array for multiple files', async () => {
      const file1 = await createTestFile('file1.txt');
      const file2 = await createTestFile('file2.txt');

      const { result } = await read(['file1.txt', 'file2.txt']);

      expect(result.files).toHaveLength(2);
      const filePaths = result.files.map((f) => f.filePath);
      expect(filePaths).toContain(file1.absolutePath);
      expect(filePaths).toContain(file2.absolutePath);
    });

    it('should mark directories in files array', async () => {
      await createTestFile('mydir', 'nested.txt');

      const { result } = await read(['mydir']);

      expect(result.files).toHaveLength(1);
      expect(result.files[0].isDirectory).toBe(true);
      expect(result.files[0].filePath).toContain('mydir');
    });

    it('should include both files and directories in files array', async () => {
      const file = await createTestFile('file.txt');
      await createTestFile('mydir', 'nested.txt');

      const { result } = await read(['file.txt', 'mydir']);

      expect(result.files).toHaveLength(2);
      const fileEntry = result.files.find((f) => !f.isDirectory);
      const dirEntry = result.files.find((f) => f.isDirectory);
      expect(fileEntry).toBeDefined();
      expect(fileEntry!.filePath).toBe(file.absolutePath);
      expect(dirEntry).toBeDefined();
      expect(dirEntry!.filePath).toContain('mydir');
    });

    it('should return empty files array when no files found', async () => {
      const { result } = await read(['nonexistent.txt']);
      expect(result.files).toHaveLength(0);
    });

    // 【補足】全体の処理が例外で失敗した場合（getProjectRoot が throw）、files は空で result.error に入る。
    it('should return empty files array on error', async () => {
      const { result } = await read(
        ['file.txt'],
        createMockConfig(tempRootDir, {
          getProjectRoot: () => {
            throw new Error('Test error');
          },
        }),
      );

      expect(result.files).toHaveLength(0);
      expect(result.error).toBeDefined();
    });
  });

  // 【補足】ファイル単位のエラーを黙って捨てず、内容と files[].error の両方に表出させることの検証。
  describe('per-file error surfacing', () => {
    it('should propagate aborts from file reads instead of returning an error message', async () => {
      const { relativePath } = await createTestFile('cancel.txt');
      const controller = new AbortController();
      controller.abort();

      await expect(
        read({ paths: [relativePath], signal: controller.signal }),
      ).rejects.toThrow(/abort/i);
    });

    it('should surface processSingleFileContent errors instead of silently skipping the file', async () => {
      // Trigger the >10MB file-size error path in processSingleFileContent:
      // 10MB + 1 byte crosses the 9.9MB threshold.
      // processSingleFileContent の 10MB 超のファイルサイズエラー経路を起こす:
      // 10MB + 1 バイトは 9.9MB の閾値を超える。
      // 【補足】エラー文には一時スナップショットのパス（qwen-validated-read-）ではなく元のファイル名を出す。
      const absolutePath = await writeRaw(
        'huge.bin',
        Buffer.alloc(10 * 1024 * 1024 + 1),
      );

      const { result, content } = await read({
        paths: ['huge.bin'],
        validatedPathIdentities: await pinNow(absolutePath),
      });

      expect(content).toContain('File size exceeds the 10MB limit');
      expect(content).toContain('huge.bin');
      expect(content).not.toContain('qwen-validated-read-');
      expect(content).not.toContain(
        'No files matching the criteria were found',
      );
      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.filePath).toBe(absolutePath);
      // Downstream callers (e.g. atCommandProcessor) inspect this field to
      // render the read as failed rather than successful.
      // 下流の呼び出し側（例: atCommandProcessor）はこのフィールドを見て、読み込みを成功ではなく失敗として描画する。
      expect(result.files[0]!.error).toMatch(/exceeds the 10MB limit/i);
      expect(result.files[0]!.error).not.toContain('qwen-validated-read-');
    });

    it('uses display paths for validated binary-file messages', async () => {
      const absolutePath = await writeRaw(
        'blob.bin',
        Buffer.from([0x00, 0x01]),
      );

      const { content } = await read({
        paths: ['blob.bin'],
        validatedPathIdentities: await pinNow(absolutePath),
        displayPaths: new Map([[absolutePath, 'alias.bin']]),
      });

      expect(content).toContain(
        'Cannot display content of binary file: alias.bin',
      );
      expect(content).not.toContain('qwen-validated-read-');
    });

    // 【補足】101MB 超のファイル（truncate で中身を書かずに大きさだけ確保）はスナップショット不可としてサイズエラーにする。
    it('surfaces a size error for a validated file too large to snapshot', async () => {
      const absolutePath = path.join(tempRootDir, 'huge-image.png');
      const handle = await fs.open(absolutePath, 'w');
      await handle.truncate(101 * 1024 * 1024 + 1);
      await handle.close();

      const { result, content } = await read({
        paths: ['huge-image.png'],
        validatedPathIdentities: await pinNow(absolutePath),
      });

      expect(result.files).toHaveLength(1);
      expect(result.files[0]!.error).toMatch(/exceeds/i);
      expect(content).not.toContain(
        'No files matching the criteria were found',
      );
    });
  });

  // Issue #6289: files attached via `@path` load their content into context
  // but were never recorded in the session FileReadCache, so a follow-up
  // Edit / WriteFile was rejected with EDIT_REQUIRES_PRIOR_READ until the
  // model redundantly re-read the file with read_file.
  // Issue #6289: `@path` で添付したファイルは内容がコンテキストに読み込まれるのに、セッションの
  // FileReadCache には記録されていなかった。そのため続く Edit / WriteFile が EDIT_REQUIRES_PRIOR_READ で
  // 拒否され、モデルが read_file で同じファイルを無駄に読み直すまで編集できなかった。
  // 【補足】Edit/WriteFile は「モデルが内容を見ていないファイルを書き換えない」ため、事前に読んだ記録を要求する。
  describe('prior-read enforcement (issue #6289)', () => {
    // Reads `paths` with a live cache; returns the cache.
    // 本物のキャッシュを付けて `paths` を読み、そのキャッシュを返す。
    // 【補足】priorReadOk は checkPriorRead()（priorReadEnforcement.ts）で「編集してよいか」を判定する。
    async function readCached(paths: string[], fileReadCacheDisabled = false) {
      const cache = new FileReadCache();
      await read(
        paths,
        createMockConfigWithCache(tempRootDir, cache, fileReadCacheDisabled),
      );
      return cache;
    }
    const priorReadOk = async (cache: FileReadCache, absolutePath: string) =>
      (await checkPriorRead(cache, absolutePath, 'editing')).ok;

    it('records an @-attached text file so a later edit passes prior-read enforcement', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('attached.ts');
      const cache = new FileReadCache();

      // Precondition: the file has never been read this session, so the
      // enforcement helper rejects an edit.
      // 前提条件: このセッションではまだ一度も読まれていないので、判定ヘルパーは編集を拒否する。
      expect(await priorReadOk(cache, absolutePath)).toBe(false);

      await read([relativePath], createMockConfigWithCache(tempRootDir, cache));

      // The @-mention read must now satisfy prior-read enforcement without
      // a redundant read_file.
      // @ メンションでの読み込みだけで、余分な read_file なしに事前読み込みチェックを満たすべき。
      expect(await priorReadOk(cache, absolutePath)).toBe(true);
    });

    it('records a validated text read by canonical path for prior-read enforcement', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('validated.ts');
      const validatedPathIdentities = await pinNow(absolutePath);
      const cache = new FileReadCache();

      await read(
        { paths: [relativePath], validatedPathIdentities },
        createMockConfigWithCache(
          tempRootDir,
          cache,
          false,
          withFs(new StandardFileSystemService()),
        ),
      );

      expect(await priorReadOk(cache, absolutePath)).toBe(true);
    });

    // 【補足】キャッシュ上は「新鮮（fresh＝読んだ後に変更されていない）」かつ「キャッシュ可能」として記録される。
    it('records the read as fresh and cacheable in the FileReadCache', async () => {
      const { relativePath, absolutePath } = await createTestFile('notes.md');

      const cache = await readCached([relativePath]);

      const status = cache.check(nodeFs.statSync(absolutePath));
      expect(status.state).toBe('fresh');
      if (status.state === 'fresh') {
        expect(status.entry.lastReadAt).toBeDefined();
        expect(status.entry.lastReadCacheable).toBe(true);
      }
    });

    it('does not record reads when fileReadCacheDisabled is set', async () => {
      const { relativePath, absolutePath } =
        await createTestFile('attached.ts');

      const cache = await readCached([relativePath], true);

      expect(cache.size()).toBe(0);
      expect(await priorReadOk(cache, absolutePath)).toBe(false);
    });

    it('does not record directories (edit enforcement still rejects them)', async () => {
      await createTestFile('mydir', 'nested.txt');
      expect((await readCached(['mydir'])).size()).toBe(0);
    });

    it('does not let a binary image attachment satisfy text-edit enforcement', async () => {
      const absolutePath = await writeRaw(
        'screenshot.png',
        Buffer.from(PNG_SIGNATURE),
      );

      const cache = await readCached(['screenshot.png']);

      // A binary payload cannot be mutated as text by Edit / WriteFile, so
      // enforcement must still reject it rather than being cleared by the
      // attachment.
      // バイナリの内容は Edit / WriteFile でテキストとして書き換えられないので、
      // 添付によってチェックが解除されるのではなく、引き続き拒否されなければならない。
      expect(await priorReadOk(cache, absolutePath)).toBe(false);
    });

    it('records a binary file as a full but non-cacheable read', async () => {
      // A `.bin` file with a null byte is classified as `binary`: unlike an
      // image it returns `stats` (so it IS recorded), but it carries no
      // `originalLineCount`, so `cacheable` must be `false`. This guards the
      // `originalLineCount !== undefined` clause of the cacheable derivation
      // — dropping it would wrongly let a non-text payload clear prior-read
      // enforcement for Edit / WriteFile.
      // ヌルバイトを含む `.bin` ファイルは `binary` に分類される: 画像と違って `stats` を返す（ので記録はされる）が、
      // `originalLineCount` を持たないので、`cacheable` は `false` でなければならない。これは cacheable の導出における
      // `originalLineCount !== undefined` の条件を守るためのテストで、その条件が抜けると、テキストでない内容が
      // Edit / WriteFile の事前読み込みチェックを誤って解除してしまう。
      const absolutePath = await writeRaw(
        'payload.bin',
        Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]),
      );

      const cache = await readCached(['payload.bin']);

      const status = cache.check(nodeFs.statSync(absolutePath));
      expect(status.state).toBe('fresh');
      if (status.state === 'fresh') {
        expect(status.entry.lastReadCacheable).toBe(false);
      }
    });

    it('records a truncated @-attached file as a partial (full: false) read', async () => {
      // This attachment exceeds both truncation caps the mock config sets —
      // the 1000-line `getTruncateToolOutputLines()` limit and the 2500-char
      // `getTruncateToolOutputThreshold()` — so `processSingleFileContent`
      // marks it `isTruncated`, which `recordAttachedFileRead` maps to
      // `full: false`. On a fresh cache a partial read leaves the sticky
      // `lastReadWasFull` at its `false` default, so this cleanly separates
      // correct behaviour (false) from the bug it guards against: recording a
      // truncated attachment as `full: true` would silently clear Edit /
      // WriteFile prior-read enforcement for a file the model only partly saw.
      // The file is still cacheable (text with a known `originalLineCount`).
      // この添付は偽 Config が設定する 2 つの切り詰め上限 — `getTruncateToolOutputLines()` の 1000 行と
      // `getTruncateToolOutputThreshold()` の 2500 文字 — の両方を超えるので、`processSingleFileContent` は
      // `isTruncated` を付け、`recordAttachedFileRead` はそれを `full: false` に対応付ける。新しいキャッシュでは
      // 部分的な読み込みは、一度 true になると戻らない `lastReadWasFull` を既定値 `false` のままにするので、
      // 正しい動作（false）と、このテストが防ぐバグとをはっきり区別できる: 切り詰めた添付を `full: true` と
      // 記録すると、モデルが一部しか見ていないファイルについて Edit / WriteFile の事前読み込みチェックを
      // 黙って解除してしまう。
      // ファイル自体は引き続きキャッシュ可能である（`originalLineCount` が分かっているテキストなので）。
      const big = Array.from(
        { length: 1500 },
        (_, i) => `const x${i} = ${i};`,
      ).join('\n');
      const absolutePath = await writeRaw('big.ts', big);

      const cache = await readCached(['big.ts']);

      const status = cache.check(nodeFs.statSync(absolutePath));
      expect(status.state).toBe('fresh');
      if (status.state === 'fresh') {
        expect(status.entry.lastReadWasFull).toBe(false);
        expect(status.entry.lastReadCacheable).toBe(true);
      }
    });
  });
});
