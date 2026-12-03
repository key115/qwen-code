/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';

import * as actualNodeFs from 'node:fs'; // For setup/teardown （テストの準備・後片付け用）
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import mime from 'mime/lite';

import {
  isWithinRoot,
  isBinaryFile,
  detectFileType,
  processSingleFileContent,
  detectBOM,
  readFileWithEncoding,
  fileExists,
  readWasmBinaryFromDisk,
  saveTruncatedToolOutput,
  formatTruncatedToolOutput,
  formatUnpersistedToolOutput,
  getRealPath,
  isEmpty,
} from './fileUtils.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { SHELL_TOOL_NAME } from '../tools/tool-names.js';
import { ToolErrorType } from '../tools/tool-error.js';

// 【補足】このファイルの役割: fileUtils.ts の単体テスト。fileUtils.ts は Read ツール
// （tools/read-file.ts）などが使うファイル読み取りの共通処理で、次を担う:
// - パスがワークスペースのルート配下か（isWithinRoot）、実パス解決、存在・空ファイル判定
// - BOM による文字コード判定と読み込み、バイナリ判定、拡張子/MIME によるファイル種別判定
// - processSingleFileContent: 1 ファイルを読み、テキストなら行番号付き・ページング・長い行の切り詰めを行い、
//   画像/PDF/音声なら base64 の inlineData としてモデル（LLM）へ渡す形に変換する
// - 大きすぎるツール出力をファイルに退避（saveTruncatedToolOutput）し、先頭/末尾だけ残して整形する
// テストの大半は一時ディレクトリに実ファイルを作って検証する。
//
// 【補足】MIME 判定ライブラリ mime/lite をモックし、各テストで getType の戻り値を指定できるようにする。
// 拡張子 → MIME 型の判定を固定し、ファイル種別判定のロジックだけを検証するため。
vi.mock('mime/lite', () => ({
  default: { getType: vi.fn() },
  getType: vi.fn(),
}));

const mockMimeGetType = mime.getType as Mock;

describe('fileUtils', () => {
  let tempRootDir: string;
  const originalProcessCwd = process.cwd;

  let testTextFilePath: string;
  let testImageFilePath: string;
  let testPdfFilePath: string;
  let testAudioFilePath: string;
  let testBinaryFilePath: string;
  let nonexistentFilePath: string;
  let directoryPath: string;

  beforeEach(() => {
    // 【補足】各テスト前に一時ディレクトリを作り、process.cwd も差し替える。
    // テスト用ファイルのパスはここで決めるだけで、実際の作成は各テストで行う（subdir だけは作成する）。
    vi.resetAllMocks(); // Reset all mocks, including mime.getType （mime.getType を含むすべてのモックをリセット）

    tempRootDir = actualNodeFs.mkdtempSync(
      path.join(os.tmpdir(), 'fileUtils-test-'),
    );
    process.cwd = vi.fn(() => tempRootDir); // Mock cwd if necessary for relative path logic within tests （テスト内の相対パス処理のために必要なら cwd をモック）

    testTextFilePath = path.join(tempRootDir, 'test.txt');
    testImageFilePath = path.join(tempRootDir, 'image.png');
    testPdfFilePath = path.join(tempRootDir, 'document.pdf');
    testAudioFilePath = path.join(tempRootDir, 'audio.mp3');
    testBinaryFilePath = path.join(tempRootDir, 'app.exe');
    nonexistentFilePath = path.join(tempRootDir, 'nonexistent.txt');
    directoryPath = path.join(tempRootDir, 'subdir');

    actualNodeFs.mkdirSync(directoryPath, { recursive: true }); // Ensure subdir exists （subdir が必ず存在するようにする）
  });

  afterEach(() => {
    if (actualNodeFs.existsSync(tempRootDir)) {
      actualNodeFs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    process.cwd = originalProcessCwd;
    vi.restoreAllMocks(); // Restore any spies （スパイをすべて元に戻す）
  });

  // 【補足】WASM（WebAssembly）バイナリをディスクから Uint8Array として読み込めるかを検証する。
  // import.meta.url は ESM で「このファイル自身の URL」を表す（CommonJS の __dirname の代わり）。
  describe('readWasmBinaryFromDisk', () => {
    it('loads a WASM binary from disk as a Uint8Array', async () => {
      const wasmFixtureUrl = new URL(
        './__fixtures__/dummy.wasm',
        import.meta.url,
      );
      const wasmFixturePath = fileURLToPath(wasmFixtureUrl);
      const result = await readWasmBinaryFromDisk(wasmFixturePath);
      const expectedBytes = new Uint8Array(
        await fsPromises.readFile(wasmFixturePath),
      );

      expect(result).toBeInstanceOf(Uint8Array);
      expect(result).toStrictEqual(expectedBytes);
    });
  });

  // 【補足】パスがルートディレクトリ配下かを判定する。ワークスペース外のファイルへのアクセスを防ぐ
  // セキュリティ上重要な判定。特に '/project/root-but-actually-different' のように文字列の前方一致だけでは
  // 誤判定するケース（プレフィックス一致の罠）を false にできることを確認している。
  describe('isWithinRoot', () => {
    const defaultRoot = path.resolve('/project/root');

    it.each([
      {
        name: 'a path directly within the root',
        path: path.join(defaultRoot, 'file.txt'),
        expected: true,
      },
      {
        name: 'a path in a subdirectory within the root',
        path: path.join(defaultRoot, 'subdir', 'file.txt'),
        expected: true,
      },
      { name: 'the root path itself', path: defaultRoot, expected: true },
      {
        name: 'a path with a trailing slash',
        path: path.join(defaultRoot, 'file.txt') + path.sep,
        expected: true,
      },
      {
        name: 'the root path with a trailing slash',
        path: defaultRoot + path.sep,
        expected: true,
      },
      {
        name: 'a sub-path of the path to check',
        path: path.resolve('/project/root/sub'),
        root: path.resolve('/project/root'),
        expected: true,
      },
      {
        name: 'a path outside the root',
        path: path.resolve('/project/other', 'file.txt'),
        expected: false,
      },
      {
        name: 'an unrelated path',
        path: path.resolve('/unrelated', 'file.txt'),
        expected: false,
      },
      {
        name: 'a path that only partially matches the root prefix',
        path: path.resolve('/project/root-but-actually-different'),
        expected: false,
      },
      {
        name: 'a root path that is a sub-path of the path to check',
        path: path.resolve('/project/root'),
        root: path.resolve('/project/root/sub'),
        expected: false,
      },
      {
        name: 'a POSIX path inside',
        path: '/project/root/file.txt',
        root: '/project/root',
        expected: true,
      },
      {
        name: 'a POSIX path outside',
        path: '/project/other/file.txt',
        root: '/project/root',
        expected: false,
      },
    ])(
      'should return $expected for $name',
      ({ path: testPath, root, expected }) => {
        expect(isWithinRoot(testPath, root || defaultRoot)).toBe(expected);
      },
    );
  });

  // 【補足】実パス（シンボリックリンク解決後の絶対パス）を返す。存在しないファイルでも例外にせず
  // path.resolve の結果を返すことを確認する。
  describe('getRealPath', () => {
    it('should resolve a real path for an existing file', () => {
      const testFile = path.join(tempRootDir, 'real.txt');
      actualNodeFs.writeFileSync(testFile, 'content');
      expect(getRealPath(testFile)).toBe(actualNodeFs.realpathSync(testFile));
    });

    it('should return absolute resolved path for a non-existent file', () => {
      const ghostFile = path.join(tempRootDir, 'ghost.txt');
      expect(getRealPath(ghostFile)).toBe(path.resolve(ghostFile));
    });

    it('should resolve symbolic links', () => {
      const targetFile = path.join(tempRootDir, 'target.txt');
      const linkFile = path.join(tempRootDir, 'link.txt');
      actualNodeFs.writeFileSync(targetFile, 'content');
      actualNodeFs.symlinkSync(targetFile, linkFile);

      expect(getRealPath(linkFile)).toBe(actualNodeFs.realpathSync(targetFile));
    });
  });

  // 【補足】ファイルが空（空白文字のみも含む）かを判定する。存在しないファイルも「空」とみなす（防御的な仕様）。
  describe('isEmpty', () => {
    it('should return false for a non-empty file', async () => {
      const testFile = path.join(tempRootDir, 'full.txt');
      actualNodeFs.writeFileSync(testFile, 'some content');
      expect(await isEmpty(testFile)).toBe(false);
    });

    it('should return true for an empty file', async () => {
      const testFile = path.join(tempRootDir, 'empty.txt');
      actualNodeFs.writeFileSync(testFile, '   ');
      expect(await isEmpty(testFile)).toBe(true);
    });

    it('should return true for a non-existent file (defensive)', async () => {
      const testFile = path.join(tempRootDir, 'ghost.txt');
      expect(await isEmpty(testFile)).toBe(true);
    });
  });

  // 【補足】fileExists は Promise<boolean> を返すので `resolves.toBe(...)` で解決値を検証する。ディレクトリも true。
  describe('fileExists', () => {
    it('should return true if the file exists', async () => {
      const testFile = path.join(tempRootDir, 'exists.txt');
      actualNodeFs.writeFileSync(testFile, 'content');
      await expect(fileExists(testFile)).resolves.toBe(true);
    });

    it('should return false if the file does not exist', async () => {
      const testFile = path.join(tempRootDir, 'does-not-exist.txt');
      await expect(fileExists(testFile)).resolves.toBe(false);
    });

    it('should return true for a directory that exists', async () => {
      const testDir = path.join(tempRootDir, 'exists-dir');
      actualNodeFs.mkdirSync(testDir);
      await expect(fileExists(testDir)).resolves.toBe(true);
    });
  });

  // 【補足】先頭バイトを調べてバイナリかを判定する。NUL バイトや制御文字の割合が多ければバイナリ。
  // 空ファイルや読めないファイル（ENOENT）は false（テキスト扱い）にすることを確認する。
  describe('isBinaryFile', () => {
    let filePathForBinaryTest: string;

    beforeEach(() => {
      filePathForBinaryTest = path.join(tempRootDir, 'binaryCheck.tmp');
    });

    afterEach(() => {
      if (actualNodeFs.existsSync(filePathForBinaryTest)) {
        actualNodeFs.unlinkSync(filePathForBinaryTest);
      }
    });

    it('should return false for an empty file', async () => {
      actualNodeFs.writeFileSync(filePathForBinaryTest, '');
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(false);
    });

    it('should return false for a typical text file', async () => {
      actualNodeFs.writeFileSync(
        filePathForBinaryTest,
        'Hello, world!\nThis is a test file with normal text content.',
      );
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(false);
    });

    it('should return true for a file with many null bytes', async () => {
      const binaryContent = Buffer.from([
        0x48, 0x65, 0x00, 0x6c, 0x6f, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]); // "He\0llo\0\0\0\0\0" （NUL バイトを多く含むデータ）
      actualNodeFs.writeFileSync(filePathForBinaryTest, binaryContent);
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(true);
    });

    it('should return true for a file with high percentage of non-printable ASCII', async () => {
      const binaryContent = Buffer.from([
        0x41, 0x42, 0x01, 0x02, 0x03, 0x04, 0x05, 0x43, 0x44, 0x06,
      ]); // AB\x01\x02\x03\x04\x05CD\x06 （印字不能な制御文字が多いデータ）
      actualNodeFs.writeFileSync(filePathForBinaryTest, binaryContent);
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(true);
    });

    it('should return false if file access fails (e.g., ENOENT)', async () => {
      // Ensure the file does not exist
      // ファイルが存在しないことを保証する
      if (actualNodeFs.existsSync(filePathForBinaryTest)) {
        actualNodeFs.unlinkSync(filePathForBinaryTest);
      }
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(false);
    });
  });

  // 【補足】BOM（Byte Order Mark: ファイル先頭の文字コード識別バイト）の検出と、それに基づく読み込みのテスト。
  // UTF-16/UTF-32 のテキストは NUL バイトを多く含むため、BOM を見ずにバイナリ判定すると誤ってバイナリ扱いになる。
  // realpath(os.tmpdir()) を使うのは、macOS で /tmp がシンボリックリンクのためパス比較がずれるのを防ぐため【推測】。
  describe('BOM detection and encoding', () => {
    let testDir: string;

    beforeEach(async () => {
      testDir = await fsPromises.mkdtemp(
        path.join(
          await fsPromises.realpath(os.tmpdir()),
          'fileUtils-bom-test-',
        ),
      );
    });

    afterEach(async () => {
      if (testDir) {
        await fsPromises.rm(testDir, { recursive: true, force: true });
      }
    });

    // 【補足】先頭バイトから文字コードと BOM の長さを返す。UTF-32 LE（FF FE 00 00）は UTF-16 LE（FF FE）と
    // 先頭が同じなので、長い方を先に判定する必要がある。BOM がない・途中までしかない場合は null。
    describe('detectBOM', () => {
      it('should detect UTF-8 BOM', () => {
        const buf = Buffer.from([
          0xef, 0xbb, 0xbf, 0x48, 0x65, 0x6c, 0x6c, 0x6f,
        ]);
        const result = detectBOM(buf);
        expect(result).toEqual({ encoding: 'utf8', bomLength: 3 });
      });

      it('should detect UTF-16 LE BOM', () => {
        const buf = Buffer.from([0xff, 0xfe, 0x48, 0x00, 0x65, 0x00]);
        const result = detectBOM(buf);
        expect(result).toEqual({ encoding: 'utf16le', bomLength: 2 });
      });

      it('should detect UTF-16 BE BOM', () => {
        const buf = Buffer.from([0xfe, 0xff, 0x00, 0x48, 0x00, 0x65]);
        const result = detectBOM(buf);
        expect(result).toEqual({ encoding: 'utf16be', bomLength: 2 });
      });

      it('should detect UTF-32 LE BOM', () => {
        const buf = Buffer.from([
          0xff, 0xfe, 0x00, 0x00, 0x48, 0x00, 0x00, 0x00,
        ]);
        const result = detectBOM(buf);
        expect(result).toEqual({ encoding: 'utf32le', bomLength: 4 });
      });

      it('should detect UTF-32 BE BOM', () => {
        const buf = Buffer.from([
          0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x48,
        ]);
        const result = detectBOM(buf);
        expect(result).toEqual({ encoding: 'utf32be', bomLength: 4 });
      });

      it('should return null for no BOM', () => {
        const buf = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
        const result = detectBOM(buf);
        expect(result).toBeNull();
      });

      it('should return null for empty buffer', () => {
        const buf = Buffer.alloc(0);
        const result = detectBOM(buf);
        expect(result).toBeNull();
      });

      it('should return null for partial BOM', () => {
        const buf = Buffer.from([0xef, 0xbb]); // Incomplete UTF-8 BOM （不完全な UTF-8 BOM）
        const result = detectBOM(buf);
        expect(result).toBeNull();
      });
    });

    // 【補足】BOM に従って正しい文字コードで読み、BOM 自体は除いた文字列を返すことを検証する。
    // 絵文字（🌍）はサロゲートペア（UTF-16 で 2 単位）になるため、各エンコーディングで正しく往復できるかの確認になる。
    describe('readFileWithEncoding', () => {
      it('should read UTF-8 BOM file correctly', async () => {
        const content = 'Hello, 世界! 🌍';
        const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
        const utf8Content = Buffer.from(content, 'utf8');
        const fullBuffer = Buffer.concat([utf8Bom, utf8Content]);

        const filePath = path.join(testDir, 'utf8-bom.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should read UTF-16 LE BOM file correctly', async () => {
        const content = 'Hello, 世界! 🌍';
        const utf16leBom = Buffer.from([0xff, 0xfe]);
        const utf16leContent = Buffer.from(content, 'utf16le');
        const fullBuffer = Buffer.concat([utf16leBom, utf16leContent]);

        const filePath = path.join(testDir, 'utf16le-bom.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should read UTF-16 BE BOM file correctly', async () => {
        const content = 'Hello, 世界! 🌍';
        // Manually encode UTF-16 BE: each char as big-endian 16-bit
        // UTF-16 BE を手動でエンコードする: 各文字をビッグエンディアンの 16 ビットにする
        // 【補足】Node.js の Buffer は utf16be を標準サポートしないため、テストデータを手作りしている。
        const utf16beBom = Buffer.from([0xfe, 0xff]);
        const chars = Array.from(content);
        const utf16beBytes: number[] = [];

        for (const char of chars) {
          const code = char.codePointAt(0)!;
          if (code > 0xffff) {
            // Surrogate pair for emoji
            // 絵文字用のサロゲートペア（U+10000 以上の文字を 2 つの 16 ビット値で表す）
            const surrogate1 = 0xd800 + ((code - 0x10000) >> 10);
            const surrogate2 = 0xdc00 + ((code - 0x10000) & 0x3ff);
            utf16beBytes.push((surrogate1 >> 8) & 0xff, surrogate1 & 0xff);
            utf16beBytes.push((surrogate2 >> 8) & 0xff, surrogate2 & 0xff);
          } else {
            utf16beBytes.push((code >> 8) & 0xff, code & 0xff);
          }
        }

        const utf16beContent = Buffer.from(utf16beBytes);
        const fullBuffer = Buffer.concat([utf16beBom, utf16beContent]);

        const filePath = path.join(testDir, 'utf16be-bom.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should read UTF-32 LE BOM file correctly', async () => {
        const content = 'Hello, 世界! 🌍';
        const utf32leBom = Buffer.from([0xff, 0xfe, 0x00, 0x00]);

        const utf32leBytes: number[] = [];
        for (const char of Array.from(content)) {
          const code = char.codePointAt(0)!;
          utf32leBytes.push(
            code & 0xff,
            (code >> 8) & 0xff,
            (code >> 16) & 0xff,
            (code >> 24) & 0xff,
          );
        }

        const utf32leContent = Buffer.from(utf32leBytes);
        const fullBuffer = Buffer.concat([utf32leBom, utf32leContent]);

        const filePath = path.join(testDir, 'utf32le-bom.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should read UTF-32 BE BOM file correctly', async () => {
        const content = 'Hello, 世界! 🌍';
        const utf32beBom = Buffer.from([0x00, 0x00, 0xfe, 0xff]);

        const utf32beBytes: number[] = [];
        for (const char of Array.from(content)) {
          const code = char.codePointAt(0)!;
          utf32beBytes.push(
            (code >> 24) & 0xff,
            (code >> 16) & 0xff,
            (code >> 8) & 0xff,
            code & 0xff,
          );
        }

        const utf32beContent = Buffer.from(utf32beBytes);
        const fullBuffer = Buffer.concat([utf32beBom, utf32beContent]);

        const filePath = path.join(testDir, 'utf32be-bom.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should read file without BOM as UTF-8', async () => {
        const content = 'Hello, 世界!';
        const filePath = path.join(testDir, 'no-bom.txt');
        await fsPromises.writeFile(filePath, content, 'utf8');

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe(content);
      });

      it('should handle empty file', async () => {
        const filePath = path.join(testDir, 'empty.txt');
        await fsPromises.writeFile(filePath, '');

        const result = await readFileWithEncoding(filePath);
        expect(result).toBe('');
      });
    });

    // 【補足】BOM 付きの UTF-8/16/32 ファイルは NUL を含んでもバイナリ扱いしないこと、
    // 一方 BOM のない本物のバイナリ（PNG 等）は引き続きバイナリと判定することを検証する。
    describe('isBinaryFile with BOM awareness', () => {
      it('should not treat UTF-8 BOM file as binary', async () => {
        const content = 'Hello, world!';
        const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
        const utf8Content = Buffer.from(content, 'utf8');
        const fullBuffer = Buffer.concat([utf8Bom, utf8Content]);

        const filePath = path.join(testDir, 'utf8-bom-test.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(false);
      });

      it('should not treat UTF-16 LE BOM file as binary', async () => {
        const content = 'Hello, world!';
        const utf16leBom = Buffer.from([0xff, 0xfe]);
        const utf16leContent = Buffer.from(content, 'utf16le');
        const fullBuffer = Buffer.concat([utf16leBom, utf16leContent]);

        const filePath = path.join(testDir, 'utf16le-bom-test.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(false);
      });

      it('should not treat UTF-16 BE BOM file as binary', async () => {
        const utf16beBom = Buffer.from([0xfe, 0xff]);
        // Simple ASCII in UTF-16 BE
        // UTF-16 BE で表した単純な ASCII 文字列（"Hello, world!"）
        const utf16beContent = Buffer.from([
          0x00,
          0x48, // H
          0x00,
          0x65, // e
          0x00,
          0x6c, // l
          0x00,
          0x6c, // l
          0x00,
          0x6f, // o
          0x00,
          0x2c, // ,
          0x00,
          0x20, // space
          0x00,
          0x77, // w
          0x00,
          0x6f, // o
          0x00,
          0x72, // r
          0x00,
          0x6c, // l
          0x00,
          0x64, // d
          0x00,
          0x21, // !
        ]);
        const fullBuffer = Buffer.concat([utf16beBom, utf16beContent]);

        const filePath = path.join(testDir, 'utf16be-bom-test.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(false);
      });

      it('should not treat UTF-32 LE BOM file as binary', async () => {
        const utf32leBom = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
        const utf32leContent = Buffer.from([
          0x48,
          0x00,
          0x00,
          0x00, // H
          0x65,
          0x00,
          0x00,
          0x00, // e
          0x6c,
          0x00,
          0x00,
          0x00, // l
          0x6c,
          0x00,
          0x00,
          0x00, // l
          0x6f,
          0x00,
          0x00,
          0x00, // o
        ]);
        const fullBuffer = Buffer.concat([utf32leBom, utf32leContent]);

        const filePath = path.join(testDir, 'utf32le-bom-test.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(false);
      });

      it('should not treat UTF-32 BE BOM file as binary', async () => {
        const utf32beBom = Buffer.from([0x00, 0x00, 0xfe, 0xff]);
        const utf32beContent = Buffer.from([
          0x00,
          0x00,
          0x00,
          0x48, // H
          0x00,
          0x00,
          0x00,
          0x65, // e
          0x00,
          0x00,
          0x00,
          0x6c, // l
          0x00,
          0x00,
          0x00,
          0x6c, // l
          0x00,
          0x00,
          0x00,
          0x6f, // o
        ]);
        const fullBuffer = Buffer.concat([utf32beBom, utf32beContent]);

        const filePath = path.join(testDir, 'utf32be-bom-test.txt');
        await fsPromises.writeFile(filePath, fullBuffer);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(false);
      });

      it('should still treat actual binary file as binary', async () => {
        // PNG header + some binary data with null bytes
        // PNG ヘッダー＋ NUL バイトを含むバイナリデータ
        const pngHeader = Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]);
        const binaryData = Buffer.from([
          0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        ]); // IHDR chunk with nulls （NUL を含む IHDR チャンク）
        const fullContent = Buffer.concat([pngHeader, binaryData]);
        const filePath = path.join(testDir, 'test.png');
        await fsPromises.writeFile(filePath, fullContent);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(true);
      });

      it('should treat file with null bytes (no BOM) as binary', async () => {
        const content = Buffer.from([
          0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64,
        ]);
        const filePath = path.join(testDir, 'null-bytes.bin');
        await fsPromises.writeFile(filePath, content);

        const result = await isBinaryFile(filePath);
        expect(result).toBe(true);
      });
    });
  });

  // 【補足】ファイル種別（text/image/pdf/audio/video/svg/binary）を判定する。
  // 基本は拡張子 → MIME 型で判定し、MIME が不明なら中身を isBinaryFile で調べる。
  // TypeScript の拡張子（.ts は MIME 上 video/mp2t と誤判定されうる）や SVG は特別扱いでテキスト/svg になる。
  describe('detectFileType', () => {
    let filePathForDetectTest: string;

    beforeEach(() => {
      filePathForDetectTest = path.join(tempRootDir, 'detectType.tmp');
      // Default: create as a text file for isBinaryFile fallback
      // 既定: isBinaryFile へのフォールバック用にテキストファイルとして作成する
      actualNodeFs.writeFileSync(filePathForDetectTest, 'Plain text content');
    });

    afterEach(() => {
      if (actualNodeFs.existsSync(filePathForDetectTest)) {
        actualNodeFs.unlinkSync(filePathForDetectTest);
      }
      vi.restoreAllMocks(); // Restore spies on actualNodeFs （actualNodeFs へのスパイを元に戻す）
    });

    it('should detect typescript type by extension (ts, mts, cts, tsx)', async () => {
      expect(await detectFileType('file.ts')).toBe('text');
      expect(await detectFileType('file.test.ts')).toBe('text');
      expect(await detectFileType('file.mts')).toBe('text');
      expect(await detectFileType('vite.config.mts')).toBe('text');
      expect(await detectFileType('file.cts')).toBe('text');
      expect(await detectFileType('component.tsx')).toBe('text');
    });

    it.each([
      { type: 'image', file: 'file.png', mime: 'image/png' },
      { type: 'image', file: 'file.jpg', mime: 'image/jpeg' },
      { type: 'pdf', file: 'file.pdf', mime: 'application/pdf' },
      { type: 'binary', file: 'archive.zip', mime: 'application/zip' },
      { type: 'binary', file: 'app.exe', mime: 'application/octet-stream' },
    ])(
      'should detect $type type for $file by extension',
      async ({ file, mime, type }) => {
        mockMimeGetType.mockReturnValueOnce(mime);
        expect(await detectFileType(file)).toBe(type);
      },
    );

    it.each([
      { type: 'audio', ext: '.mp3', mime: 'audio/mpeg' },
      { type: 'video', ext: '.mp4', mime: 'video/mp4' },
    ])(
      'should detect $type type for binary files with $ext extension',
      async ({ type, ext, mime }) => {
        const filePath = path.join(tempRootDir, `test${ext}`);
        const binaryContent = Buffer.from([
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ]);
        actualNodeFs.writeFileSync(filePath, binaryContent);

        mockMimeGetType.mockReturnValueOnce(mime);
        expect(await detectFileType(filePath)).toBe(type);

        actualNodeFs.unlinkSync(filePath);
      },
    );

    it('should detect svg type by extension', async () => {
      expect(await detectFileType('image.svg')).toBe('svg');
      expect(await detectFileType('image.icon.svg')).toBe('svg');
    });

    it('should use isBinaryFile for unknown extensions and detect as binary', async () => {
      mockMimeGetType.mockReturnValueOnce(false); // Unknown mime type （MIME 型が不明）
      // Create a file that isBinaryFile will identify as binary
      // isBinaryFile がバイナリと判定するファイルを作成する
      const binaryContent = Buffer.from([
        0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a,
      ]);
      actualNodeFs.writeFileSync(filePathForDetectTest, binaryContent);
      expect(await detectFileType(filePathForDetectTest)).toBe('binary');
    });

    it('should default to text if mime type is unknown and content is not binary', async () => {
      mockMimeGetType.mockReturnValueOnce(false); // Unknown mime type （MIME 型が不明）
      // filePathForDetectTest is already a text file by default from beforeEach
      // filePathForDetectTest は beforeEach で既定のテキストファイルとして作成済み
      expect(await detectFileType(filePathForDetectTest)).toBe('text');
    });

    // 【補足】.adp は MIME 上 audio/adpcm だが、実際には XML のテキストファイルであることがある（issue #16888）。
    // 音声/動画の MIME でも中身がバイナリでなければテキストとして扱うことを確認する回帰テスト。
    it('should detect .adp files with XML content as text, not audio (#16888)', async () => {
      const adpFilePath = path.join(tempRootDir, 'test.adp');
      const xmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<AdapterType Name="ATimeOut" Comment="Adapter for timed events">
  <InterfaceList>
    <EventInputs>
      <Event Name="TimeOut"/>
    </EventInputs>
  </InterfaceList>
</AdapterType>`;
      actualNodeFs.writeFileSync(adpFilePath, xmlContent);
      mockMimeGetType.mockReturnValueOnce('audio/adpcm');

      expect(await detectFileType(adpFilePath)).toBe('text');

      actualNodeFs.unlinkSync(adpFilePath);
    });
  });

  // 【補足】Read ツールの中核処理。ファイル 1 つを読み、モデルに渡す llmContent（本文）と
  // UI に表示する returnDisplay（要約メッセージ）、エラー情報などを返す。
  // 引数の 4・5 番目は開始行（1 始まり）と読む行数。既定では 2000 行・1 行 2000 文字で切り詰める。
  describe('processSingleFileContent', () => {
    beforeEach(() => {
      // Ensure files exist for statSync checks before readFile might be mocked
      // readFile がモックされる前に statSync チェック用のファイルを用意しておく
      // 【補足】【注意: 実装との差異】実際の処理は既存ファイルを削除しているだけで、作成は各テストで行っている。
      if (actualNodeFs.existsSync(testTextFilePath))
        actualNodeFs.unlinkSync(testTextFilePath);
      if (actualNodeFs.existsSync(testImageFilePath))
        actualNodeFs.unlinkSync(testImageFilePath);
      if (actualNodeFs.existsSync(testPdfFilePath))
        actualNodeFs.unlinkSync(testPdfFilePath);
      if (actualNodeFs.existsSync(testAudioFilePath))
        actualNodeFs.unlinkSync(testAudioFilePath);
      if (actualNodeFs.existsSync(testBinaryFilePath))
        actualNodeFs.unlinkSync(testBinaryFilePath);
    });

    it('should read a text file successfully', async () => {
      const content = 'Line 1\\nLine 2\\nLine 3';
      actualNodeFs.writeFileSync(testTextFilePath, content);
      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      // Content now includes line numbers
      // 内容には行番号が含まれる（`行番号\t本文` 形式）
      expect(result.llmContent).toContain('1\tLine 1');
      expect(result.returnDisplay).toBe('');
      expect(result.error).toBeUndefined();
    });

    it('should handle file not found', async () => {
      const result = await processSingleFileContent(
        nonexistentFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(result.error).toContain('File not found');
      expect(result.returnDisplay).toContain('File not found');
    });

    it('should handle read errors for text files', async () => {
      // Use a file path that doesn't exist but pass existsSync by creating then removing
      // 存在しないパスではなく、いったん作成してから読めなくすることで存在チェックは通す
      // 【補足】【注意: 実装との差異】コメントは「作成して削除」とあるが、実際は chmod 0o000 で読み取り不可にしている。
      // root 権限で実行すると読めてしまうため、環境によっては期待どおりにならない点に注意【推測】。
      const errorFilePath = path.join(tempRootDir, 'error-file.txt');
      actualNodeFs.writeFileSync(errorFilePath, 'content');
      // Make file unreadable
      // ファイルを読み取り不可にする
      actualNodeFs.chmodSync(errorFilePath, 0o000);

      const result = await processSingleFileContent(
        errorFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(result.error).toBeDefined();
      expect(result.returnDisplay).toBeDefined();
      // Restore permissions for cleanup
      // 後片付けのため権限を戻す
      actualNodeFs.chmodSync(errorFilePath, 0o644);
    });

    it('should handle read errors for image/pdf files', async () => {
      actualNodeFs.writeFileSync(testImageFilePath, 'content'); // File must exist （ファイルが存在している必要がある）
      mockMimeGetType.mockReturnValue('image/png');
      const readError = new Error('Simulated image read error');
      vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(readError);

      const result = await processSingleFileContent(
        testImageFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(result.error).toContain('Simulated image read error');
      expect(result.returnDisplay).toContain('Simulated image read error');
    });

    // 【補足】画像・PDF・音声はテキスト化せず、base64 文字列と MIME 型を持つ inlineData として返す
    // （マルチモーダル対応モデルにそのまま渡すため）。`as { inlineData: ... }` は llmContent がユニオン型なので
    // 型アサーションで形を指定してプロパティを参照している。
    it('should process an image file', async () => {
      const fakePngData = Buffer.from('fake png data');
      actualNodeFs.writeFileSync(testImageFilePath, fakePngData);
      mockMimeGetType.mockReturnValue('image/png');
      const result = await processSingleFileContent(
        testImageFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(
        (result.llmContent as { inlineData: unknown }).inlineData,
      ).toBeDefined();
      expect(
        (result.llmContent as { inlineData: { mimeType: string } }).inlineData
          .mimeType,
      ).toBe('image/png');
      expect(
        (result.llmContent as { inlineData: { data: string } }).inlineData.data,
      ).toBe(fakePngData.toString('base64'));
      expect(result.returnDisplay).toContain('Read image file: image.png');
    });

    it('should process a PDF file', async () => {
      const fakePdfData = Buffer.from('fake pdf data');
      actualNodeFs.writeFileSync(testPdfFilePath, fakePdfData);
      mockMimeGetType.mockReturnValue('application/pdf');
      const result = await processSingleFileContent(
        testPdfFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(
        (result.llmContent as { inlineData: unknown }).inlineData,
      ).toBeDefined();
      expect(
        (result.llmContent as { inlineData: { mimeType: string } }).inlineData
          .mimeType,
      ).toBe('application/pdf');
      expect(
        (result.llmContent as { inlineData: { data: string } }).inlineData.data,
      ).toBe(fakePdfData.toString('base64'));
      expect(result.returnDisplay).toContain('Read pdf file: document.pdf');
    });

    it('should process an audio file', async () => {
      const fakeMp3Data = Buffer.from([
        0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
      ]);
      actualNodeFs.writeFileSync(testAudioFilePath, fakeMp3Data);
      mockMimeGetType.mockReturnValue('audio/mpeg');
      const result = await processSingleFileContent(
        testAudioFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(
        (result.llmContent as { inlineData: unknown }).inlineData,
      ).toBeDefined();
      expect(
        (result.llmContent as { inlineData: { mimeType: string } }).inlineData
          .mimeType,
      ).toBe('audio/mpeg');
      expect(
        (result.llmContent as { inlineData: { data: string } }).inlineData.data,
      ).toBe(fakeMp3Data.toString('base64'));
      expect(result.returnDisplay).toContain('Read audio file: audio.mp3');
    });

    // 【補足】SVG は画像だが中身は XML テキストなので、1MB 未満ならテキストとしてそのまま返す。
    it('should read an SVG file as text when under 1MB', async () => {
      const svgContent = `
    <svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
      <rect width="100" height="100" fill="blue" />
    </svg>
  `;
      const testSvgFilePath = path.join(tempRootDir, 'test.svg');
      actualNodeFs.writeFileSync(testSvgFilePath, svgContent, 'utf-8');

      mockMimeGetType.mockReturnValue('image/svg+xml');

      const result = await processSingleFileContent(
        testSvgFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );

      expect(result.llmContent).toBe(svgContent);
      expect(result.returnDisplay).toContain('Read SVG as text');
    });

    it('should skip binary files', async () => {
      actualNodeFs.writeFileSync(
        testBinaryFilePath,
        Buffer.from([0x00, 0x01, 0x02]),
      );
      mockMimeGetType.mockReturnValueOnce('application/octet-stream');

      const result = await processSingleFileContent(
        testBinaryFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(result.llmContent).toContain('binary');
      expect(result.returnDisplay).toContain('binary');
    });

    it('should handle path being a directory', async () => {
      const result = await processSingleFileContent(
        directoryPath,
        tempRootDir,
        new StandardFileSystemService(),
      );
      expect(result.error).toContain('Path is a directory');
      expect(result.returnDisplay).toContain('Path is a directory');
    });

    it('should paginate text files correctly (startLine and endLine)', async () => {
      const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
        6,
        10,
      ); // Read 10 lines starting from line 6 (1-based) （6 行目（1 始まり）から 10 行読む）

      // Content includes line numbers
      // 内容には行番号が含まれる
      const content = result.llmContent as string;
      expect(content).toContain('6\tLine 6');
      expect(content).toContain('10\tLine 10');
      expect(result.returnDisplay).toBe('Read lines 6-15 of 20 from test.txt');
      expect(result.isTruncated).toBe(true);
      expect(result.originalLineCount).toBe(20);
    });

    it('should identify truncation when reading the end of a file', async () => {
      const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      // Read from line 11, limit 20 lines. Only 10 lines remain (11-20).
      // 11 行目から最大 20 行読む。残りは 10 行（11〜20）しかない。
      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
        11,
        20,
      );

      const content = result.llmContent as string;
      expect(content).toContain('11\tLine 11');
      expect(content).toContain('20\tLine 20');
      expect(result.returnDisplay).toBe('Read lines 11-20 of 20 from test.txt');
      expect(result.isTruncated).toBe(true); // Start is not 1, so truncated （開始が 1 行目ではないので切り詰め扱い）
      expect(result.originalLineCount).toBe(20);
    });

    it('should handle endLine exceeding file length', async () => {
      const lines = ['Line 1', 'Line 2'];
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
        1,
        10,
      );

      const content = result.llmContent as string;
      expect(content).toContain('1\tLine 1');
      expect(content).toContain('2\tLine 2');
      expect(result.returnDisplay).toBe('');
      expect(result.isTruncated).toBe(false);
      expect(result.originalLineCount).toBe(2);
      expect(result.linesShown).toEqual([1, 2]);
    });

    // 【補足】1 行 2000 文字を超える行は '...(truncated)' を付けて切り詰め、表示メッセージにもその旨が出る。
    it('should truncate long lines in text files', async () => {
      const longLine = 'a'.repeat(2500);
      actualNodeFs.writeFileSync(
        testTextFilePath,
        `Short line\n${longLine}\nAnother short line`,
      );

      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );

      expect(result.llmContent).toContain('Short line');
      expect(result.llmContent).toContain(
        longLine.substring(0, 2000) + '...(truncated)',
      );
      expect(result.llmContent).toContain('Another short line');
      expect(result.returnDisplay).toBe(
        'Read all 3 lines from test.txt (some lines were shortened)',
      );
      expect(result.isTruncated).toBe(true);
    });

    it('should truncate when line count exceeds the default limit', async () => {
      const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      // No ranges provided, should use default limit (2000)
      // 範囲指定なしなので既定の上限（2000 行）が使われるはず
      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );

      expect(result.isTruncated).toBe(true);
      expect(result.returnDisplay).toBe(
        'Read lines 1-2000 of 2500 from test.txt',
      );
      expect(result.linesShown).toEqual([1, 2000]);
    });

    it('should truncate when a line length exceeds the character limit', async () => {
      const longLine = 'b'.repeat(2500);
      const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`);
      lines.push(longLine); // Total 11 lines （合計 11 行になる）
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      // Read all 11 lines, including the long one
      // 長い行を含めて 11 行すべて読む
      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
        1,
        11,
      );

      expect(result.isTruncated).toBe(true);
      expect(result.returnDisplay).toBe(
        'Read all 11 lines from test.txt (some lines were shortened)',
      );
    });

    it('should truncate both line count and line length when both exceed limits', async () => {
      const linesWithLongInMiddle = Array.from(
        { length: 20 },
        (_, i) => `Line ${i + 1}`,
      );
      linesWithLongInMiddle[4] = 'c'.repeat(2500);
      actualNodeFs.writeFileSync(
        testTextFilePath,
        linesWithLongInMiddle.join('\n'),
      );

      // Read 10 lines out of 20, including the long line
      // 20 行中、長い行を含む 10 行を読む
      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
        1,
        10,
      );
      expect(result.isTruncated).toBe(true);
      expect(result.returnDisplay).toBe(
        'Read lines 1-10 of 20 from test.txt (some lines were shortened)',
      );
    });

    it('should return an error if the file size exceeds the output limit', async () => {
      // Write a file larger than MAX_OUTPUT_SIZE (256KB)
      // MAX_OUTPUT_SIZE（256KB）より大きいファイルを書く
      // 【補足】サイズ超過時は内容を返さず FILE_TOO_LARGE のエラー種別を返す（モデルのコンテキストを溢れさせないため）。
      const largeContent = 'x'.repeat(300 * 1024);
      actualNodeFs.writeFileSync(testTextFilePath, largeContent);

      const result = await processSingleFileContent(
        testTextFilePath,
        tempRootDir,
        new StandardFileSystemService(),
      );

      expect(result.error).toContain('exceeds maximum allowed size');
      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
    });
  });

  // 【補足】ツール出力（シェルコマンドの結果など）が大きすぎる場合、全文を
  // <保存先>/tool-outputs/<ツール名>_<id>.txt に退避し、モデルには先頭 20%・末尾 80% だけを
  // 「全文はこのファイルを参照」という案内付きで渡す。ファイル名に使う値はパストラバーサル（../ でディレクトリ外へ
  // 出る攻撃）を防ぐため英数字以外を '_' に置き換える（サニタイズ）ことを検証する。
  describe('saveTruncatedToolOutput & formatTruncatedToolOutput', () => {
    it('should save content to a file with safe name', async () => {
      const content = 'some content';
      const toolName = 'shell';
      const id = 'shell_123';

      const result = await saveTruncatedToolOutput(
        content,
        toolName,
        id,
        tempRootDir,
      );

      const expectedOutputFile = path.join(
        tempRootDir,
        'tool-outputs',
        'shell_123.txt',
      );
      expect(result.outputFile).toBe(expectedOutputFile);

      const savedContent = await fsPromises.readFile(
        expectedOutputFile,
        'utf-8',
      );
      expect(savedContent).toBe(content);
    });

    it('should sanitize tool name in filename', async () => {
      const content = 'content';
      const toolName = '../../dangerous/tool';
      const id = 1;

      const result = await saveTruncatedToolOutput(
        content,
        toolName,
        id,
        tempRootDir,
      );

      // ../../dangerous/tool -> ______dangerous_tool
      // ../../dangerous/tool → ______dangerous_tool（記号はすべて '_' に置換）
      const expectedOutputFile = path.join(
        tempRootDir,
        'tool-outputs',
        '______dangerous_tool_1.txt',
      );
      expect(result.outputFile).toBe(expectedOutputFile);
    });

    // skip: 现存失败
    // スキップ: 現在失敗している（既知の失敗）
    // 【補足】id が既にツール名で始まる場合にツール名を二重に付けないことを確認するテストだが、現状は無効化されている。
    it.skip('should not duplicate tool name when id already starts with it', async () => {
      const content = 'content';
      const toolName = SHELL_TOOL_NAME;
      const id = `${SHELL_TOOL_NAME}_1707400000000_0`;

      const result = await saveTruncatedToolOutput(
        content,
        toolName,
        id,
        tempRootDir,
      );

      const expectedOutputFile = path.join(
        tempRootDir,
        'tool-outputs',
        `${SHELL_TOOL_NAME}_1707400000000_0.txt`,
      );
      expect(result.outputFile).toBe(expectedOutputFile);
    });

    it('should sanitize id in filename', async () => {
      const content = 'content';
      const toolName = 'shell';
      const id = '../../etc/passwd';

      const result = await saveTruncatedToolOutput(
        content,
        toolName,
        id,
        tempRootDir,
      );

      // ../../etc/passwd -> ______etc_passwd
      // ../../etc/passwd → ______etc_passwd に置換される
      const expectedOutputFile = path.join(
        tempRootDir,
        'tool-outputs',
        'shell_______etc_passwd.txt',
      );
      expect(result.outputFile).toBe(expectedOutputFile);
    });

    it('should sanitize sessionId in filename/path', async () => {
      const content = 'content';
      const toolName = 'shell';
      const id = 'shell_1';
      const sessionId = '../../etc/passwd';

      const result = await saveTruncatedToolOutput(
        content,
        toolName,
        id,
        tempRootDir,
        sessionId,
      );

      // ../../etc/passwd -> ______etc_passwd
      // ../../etc/passwd → ______etc_passwd（セッション ID もサニタイズしてサブディレクトリ名にする）
      const expectedOutputFile = path.join(
        tempRootDir,
        'tool-outputs',
        'session-______etc_passwd',
        'shell_1.txt',
      );
      expect(result.outputFile).toBe(expectedOutputFile);
    });

    it('should truncate showing first 20% and last 80%', () => {
      const content = 'abcdefghijklmnopqrstuvwxyz'; // 26 chars （26 文字）
      const outputFile = '/tmp/out.txt';

      // maxChars=10 -> head=2 (20%), tail=8 (80%)
      // maxChars=10 → 先頭 2 文字（20%）と末尾 8 文字（80%）を残す
      const formatted = formatTruncatedToolOutput(content, outputFile, 10);

      expect(formatted).toContain('Showing first 2 and last 8 characters');
      expect(formatted).toContain('For full output see: /tmp/out.txt');
      expect(formatted).toContain('ab'); // first 2 chars （先頭の 2 文字）
      expect(formatted).toContain('stuvwxyz'); // last 8 chars （末尾の 8 文字）
      expect(formatted).toContain('[16 characters omitted]'); // 26 - 2 - 8 = 16 （省略された文字数）
    });

    it('should format large content with head/tail truncation', () => {
      const content = 'a'.repeat(50000);
      const outputFile = '/tmp/out.txt';

      // maxChars=4000 -> head=800 (20%), tail=3200 (80%)
      // maxChars=4000 → 先頭 800 文字（20%）、末尾 3200 文字（80%）。数値は 3,200 のように桁区切りで表示される
      const formatted = formatTruncatedToolOutput(content, outputFile, 4000);

      expect(formatted).toContain(
        'Showing first 800 and last 3,200 characters',
      );
      expect(formatted).toContain('For full output see: /tmp/out.txt');
      expect(formatted).toContain('[46,000 characters omitted]'); // 50000 - 800 - 3200 （省略された文字数）
    });

    // 【補足】出力の退避ファイル作成に失敗した場合（権限エラー等）は、ファイル参照の案内の代わりに
    // 失敗理由を含めつつ、全体を予算（budget）文字数以内に収めた先頭/末尾の抜粋を返す。
    it('should format unpersisted output with head/tail and failure reason', () => {
      const content = `${'H'.repeat(3000)}${'M'.repeat(2000)}`;
      const formatted = formatUnpersistedToolOutput(
        content,
        1000,
        new Error("EACCES: permission denied, mkdir '/tmp/tool-outputs'"),
      );

      expect(formatted).toContain('could not be saved locally');
      expect(formatted).toContain("EACCES: permission denied, mkdir '/tmp");
      expect(formatted.length).toBeLessThanOrEqual(1000);
      expect(formatted).toContain('characters omitted');
      expect(formatted.startsWith('Output too large')).toBe(true);
      expect(formatted).toContain('HH');
      expect(formatted.endsWith('M'.repeat(8))).toBe(true);
      expect(formatted).not.toContain('For full output see');
    });

    // 【補足】予算が極端に小さくても、長い失敗理由を含めて必ず予算以内（かつ空でない）に収まることを確認する。
    it.each([1, 10, 100, 1000, 50_000])(
      'includes notices and long failure reasons within the %i character budget',
      (budget) => {
        const formatted = formatUnpersistedToolOutput(
          'x'.repeat(100_000),
          budget,
          new Error(`EACCES: ${'long-path/'.repeat(1000)}`),
        );
        expect(formatted.length).toBeGreaterThan(0);
        expect(formatted.length).toBeLessThanOrEqual(budget);
      },
    );

    it('should keep unpersisted output unchanged when within budget', () => {
      expect(
        formatUnpersistedToolOutput('short content', 50, new Error('boom')),
      ).toBe('short content');
    });
  });
});
