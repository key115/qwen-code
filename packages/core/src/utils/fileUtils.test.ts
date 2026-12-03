/**
 * @license
 * Copyright 2025 Google LLC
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
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import mime from 'mime/lite';
import type { Part } from '@google/genai';
import sharp, { type PngOptions } from 'sharp';

import {
  isWithinRoot,
  isBinaryFile,
  detectFileType,
  processSingleFileContent,
  detectBOM,
  readFileWithLineAndLimit,
  readFileWithEncoding,
  readFileWithEncodingInfo,
  detectFileEncoding,
  fileExists,
  type ProcessedFileReadResult,
  type ProcessSingleFileContentOptions,
} from './fileUtils.js';
import { decodeBufferWithEncodingInfo } from '../services/sync-file-encoding.js';
import { iconvEncode } from './iconvHelper.js';
import { LargeNonUtf8TextError } from './read-text-range.js';
import type { Config } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { ToolErrorType } from '../tools/tool-error.js';
import {
  PDF_MAX_PAGES_PER_READ,
  renderPDFPagesToImages,
  resetPdftotextCache,
} from './pdf.js';
import { VISION_BRIDGE_MAX_IMAGES } from './vision-bridge-constants.js';

// 【補足】このファイルの役割: fileUtils.ts（ファイル読み込みの中核ユーティリティ）の単体テスト。
// fileUtils.ts は read_file ツール（tools/read-file.ts）、read_many_files（tools/readManyFiles.ts）、
// @ 参照の読み込み（utils/pathReader.ts）などから使われ、ファイルを「LLM に渡せる形」に変換する。
// 主な検証対象:
// - isWithinRoot / fileExists / isBinaryFile: パスの包含判定・存在確認・バイナリ判定
// - detectBOM / readFileWithEncoding* / detectFileEncoding: BOM（バイトオーダーマーク）と文字コード判定
//   （UTF-8/16/32、GBK など）。誤ると文字化けしたテキストがモデルに渡る
// - detectFileType: 拡張子・MIME・マジックバイトから text/image/pdf/audio/video/binary/svg/notebook を判定
// - processSingleFileContent: 種別ごとの読み込み（行範囲・切り詰め・画像の base64 化・PDF のテキスト抽出／
//   ページ画像化・モデルが非対応のモダリティの案内文など）と、その結果 ProcessedFileReadResult の形
// 外部コマンド（pdfinfo / pdftotext）は execFile をモックし、実ファイルは一時ディレクトリに作って検証する。

// 【補足】mime/lite（拡張子から MIME 型を引くライブラリ）をモックし、各テストで getType の戻り値を指定できるようにする。
vi.mock('mime/lite', () => ({
  default: { getType: vi.fn() },
  getType: vi.fn(),
}));

// Mock execFile so isPdftotextAvailable does not spawn a real process.
// On platforms where pdftotext is not installed (e.g. Windows CI),
// the 5-second execFile timeout can exceed the default 5s test timeout.
//
// 日本語
// isPdftotextAvailable が本物のプロセスを起動しないよう execFile をモックする。
// pdftotext がインストールされていない環境（例: Windows の CI）では、execFile の 5 秒タイムアウトが
// テストの既定タイムアウト 5 秒を超えてしまうことがあるため。
// 【補足】既定では「コマンドが見つからない（ENOENT）」エラーを非同期（setImmediate）でコールバックに返す。
// 個別テストでは後述の mockExecResult() で 1 回分ずつ結果を上書きする。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(
      (
        _command: string,
        _args: string[],
        _optionsOrCallback: unknown,
        _callback?: unknown,
      ) => {
        // Resolve the callback (supports both signatures of execFile)
        // コールバックを特定する（execFile のオプション有り／無しの両方の呼び出し形式に対応）
        const cb =
          typeof _optionsOrCallback === 'function'
            ? _optionsOrCallback
            : _callback;
        const error = Object.assign(new Error('Command not found'), {
          code: 'ENOENT',
        });
        if (typeof cb === 'function') {
          setImmediate(() => cb(error, '', ''));
        }
        return {
          kill: vi.fn(),
          on: vi.fn(),
        } as unknown as import('node:child_process').ChildProcess;
      },
    ),
  };
});

// Keep the real pdf.js (extractPDFText, page-count gates, etc. drive the
// text path via the mocked execFile above) but stub out the image renderer so
// tests don't shell out to poppler / touch the filesystem. pdf.test.ts covers
// renderPDFPagesToImages itself.
//
// 日本語
// pdf.js は本物を使う（extractPDFText やページ数による制限などは、上でモックした execFile を通して
// テキスト経路を動かす）が、画像レンダラだけはスタブにして、テストが poppler を外部実行したり
// ファイルシステムに触れたりしないようにする。renderPDFPagesToImages 自体は pdf.test.ts でテストしている。
vi.mock('./pdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pdf.js')>();
  return { ...actual, renderPDFPagesToImages: vi.fn() };
});

// Config lazily loads the Omni module for processSingleFileContent;
// vitest intercepts dynamic imports too, so a registry mock is what stubs
// the delivery pipeline. Safe for every non-omni test: the cheap
// `config.isOmniEnabled?.()` gate runs BEFORE the import, and the default
// mockConfig has no isOmniEnabled.
//
// 日本語
// processSingleFileContent は Omni モジュール（音声・動画などのメディアを別経路でモデルへ届ける仕組み）を
// 遅延読み込み（動的 import）する。vitest は動的 import も横取りするので、モジュールレジストリのモックで
// 配信パイプラインをスタブにできる。Omni 以外のテストには影響しない: 安価な
// `config.isOmniEnabled?.()` の判定が import より *前に* 実行され、既定の mockConfig には isOmniEnabled が無いため。
// 【補足】vi.mock のファクトリは巻き上げ（hoisting）られるので、参照するモック群は vi.hoisted() で先に作る。
const omniGateMocks = vi.hoisted(() => ({
  isOmniDeliveryActive: vi.fn(),
  sniffFileModality: vi.fn(),
  readMediaViaOmniDelivery: vi.fn(),
}));
vi.mock('../omni/index.js', () => omniGateMocks);

const mockMimeGetType = mime.getType as Mock;
const mockExecFile = vi.mocked(execFile);
const mockRender = vi.mocked(renderPDFPagesToImages);

type ExecResult = { stdout: string; stderr: string; code: number };

// 【補足】次の execFile 呼び出し 1 回分（mockImplementationOnce）の結果を予約するヘルパー。
// code が 0 以外ならエラー付きでコールバックする。複数回呼ぶと、呼び出し順に結果が消費される。
function mockExecResult(result: ExecResult) {
  mockExecFile.mockImplementationOnce(
    (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      const callback = cb as (
        err: Error | null,
        stdout: string,
        stderr: string,
      ) => void;
      if (result.code !== 0) {
        const err = new Error('command failed') as Error & { code: number };
        err.code = result.code;
        callback(err, result.stdout, result.stderr);
      } else {
        callback(null, result.stdout, result.stderr);
      }
      return {
        kill: vi.fn(),
        on: vi.fn(),
      } as unknown as import('node:child_process').ChildProcess;
    },
  );
}

// Canned exec results, queued in call order by mockExecResult: pdfinfo page
// counts, the pdftotext version probe, and pdftotext output.
//
// 日本語
// mockExecResult で呼び出し順に積む、あらかじめ用意した実行結果: pdfinfo のページ数、
// pdftotext のバージョン確認（存在チェック）、pdftotext の出力。
// 【補足】DENSE は文字がぎっしり詰まったテキスト（＝テキスト抽出で十分な PDF）、
// BLANK は空白だけ（＝スキャン画像のみの PDF など、テキストが取れない場合）を表す。
const execOk = (stdout: string): ExecResult => ({
  stdout,
  stderr: '',
  code: 0,
});
const pdfinfo = (pages: number) => execOk(`Pages:          ${pages}\n`);
const NO_PDFINFO = { stdout: '', stderr: 'pdfinfo missing', code: 1 };
const PDFTOTEXT = { stdout: '', stderr: 'pdftotext version', code: 0 };
const DENSE = execOk('x'.repeat(80_000));
const BLANK = execOk('   ');

const MB = 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
// A real, decodable two-frame GIF.
// 実際にデコード可能な 2 フレームの GIF（アニメーション GIF）。
const TWO_FRAME_GIF = Buffer.from(
  '47494638396101000100800000000000ffffff21f90400010000002c000000000100010000020244010021f90400010000002c00000000010001000002024c01003b',
  'hex',
);
// Needs enough GBK content for chardet to reliably detect the encoding.
// chardet（文字コード推定ライブラリ）が確実に判定できるよう、十分な量の GBK（中国語の文字コード）文字列が必要。
const GBK_TEXT = '你好世界这是中文内容用于测试编码检测';
const GBK_BYTES = iconvEncode(GBK_TEXT, 'gbk');

describe('fileUtils', () => {
  let tempRootDir: string;
  const originalProcessCwd = process.cwd;

  let testTextFilePath: string;
  let testImageFilePath: string;
  let testPdfFilePath: string;
  let testBinaryFilePath: string;
  let nonexistentFilePath: string;
  let directoryPath: string;

  const fsService = new StandardFileSystemService();

  // 【補足】processSingleFileContent が参照する Config の最小限のモック。
  // 切り詰めしきい値（2500 文字 / 500 行）、作業ディレクトリ、モデル名、モデルの入力モダリティ
  // （画像・動画に対応）、ファイルシステムサービス、ツール一覧（画像拡大ツール zoom_image の有無判定用）を返す。
  // `as unknown as Config` は、必要なメソッドだけ持つオブジェクトを Config 型として扱うための二段キャスト。
  const mockConfig = {
    getTruncateToolOutputThreshold: () => 2500,
    getTruncateToolOutputLines: () => 500,
    getTargetDir: () => tempRootDir,
    getModel: () => 'qwen3.5-plus',
    getContentGeneratorConfig: () => ({
      modalities: { image: true, video: true },
    }),
    getFileSystemService: () => fsService,
    getToolRegistry: () => ({
      getFunctionDeclarations: () => [
        { name: 'read_file' },
        { name: 'tool_search' },
      ],
      getDeferredToolSummary: () => [{ name: 'zoom_image' }],
      getCodeModeBindingPlan: () => ({
        bindings: [{ name: 'zoom_image' }],
        collisions: [],
      }),
    }),
  } as unknown as Config;

  const writeTemp = (name: string, data: string | Buffer) => {
    const filePath = path.join(tempRootDir, name);
    actualNodeFs.writeFileSync(filePath, data);
    return filePath;
  };

  beforeEach(() => {
    vi.resetAllMocks(); // Reset all mocks, including mime.getType （mime.getType を含む全モックをリセット）
    // 【補足】pdftotext の有無はモジュール内でキャッシュされるので、テストごとにリセットする。
    resetPdftotextCache();

    tempRootDir = actualNodeFs.mkdtempSync(
      path.join(os.tmpdir(), 'fileUtils-test-'),
    );
    process.cwd = vi.fn(() => tempRootDir); // Mock cwd if necessary for relative path logic within tests （テスト内の相対パス処理用に cwd をモック）

    testTextFilePath = path.join(tempRootDir, 'test.txt');
    testImageFilePath = path.join(tempRootDir, 'image.png');
    testPdfFilePath = path.join(tempRootDir, 'document.pdf');
    testBinaryFilePath = path.join(tempRootDir, 'app.exe');
    nonexistentFilePath = path.join(tempRootDir, 'nonexistent.txt');
    directoryPath = path.join(tempRootDir, 'subdir');

    actualNodeFs.mkdirSync(directoryPath, { recursive: true }); // Ensure subdir exists （subdir を確実に作成）
  });

  afterEach(() => {
    if (actualNodeFs.existsSync(tempRootDir)) {
      actualNodeFs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    process.cwd = originalProcessCwd;
    vi.restoreAllMocks(); // Restore any spies （スパイをすべて元に戻す）
  });

  // 【補足】isWithinRoot はツールがワークスペース外のファイルを読み書きしないためのセキュリティ境界チェックに使われる。
  // 特に「/project/root-but-actually-different」のような単純な前方一致の誤判定を防げているかが重要。
  describe('isWithinRoot', () => {
    const root = path.resolve('/project/root');

    it('should return true for paths directly within the root', () => {
      expect(isWithinRoot(path.join(root, 'file.txt'), root)).toBe(true);
      expect(isWithinRoot(path.join(root, 'subdir', 'file.txt'), root)).toBe(
        true,
      );
    });

    it('should return true for the root path itself', () => {
      expect(isWithinRoot(root, root)).toBe(true);
    });

    it('should return false for paths outside the root', () => {
      expect(
        isWithinRoot(path.resolve('/project/other', 'file.txt'), root),
      ).toBe(false);
      expect(isWithinRoot(path.resolve('/unrelated', 'file.txt'), root)).toBe(
        false,
      );
    });

    it('should return false for paths that only partially match the root prefix', () => {
      expect(
        isWithinRoot(
          path.resolve('/project/root-but-actually-different'),
          root,
        ),
      ).toBe(false);
    });

    it('should handle paths with trailing slashes correctly', () => {
      expect(isWithinRoot(path.join(root, 'file.txt') + path.sep, root)).toBe(
        true,
      );
      expect(isWithinRoot(root + path.sep, root)).toBe(true);
    });

    it('should handle different path separators (POSIX vs Windows)', () => {
      const posixRoot = '/project/root';
      expect(isWithinRoot('/project/root/file.txt', posixRoot)).toBe(true);
      expect(isWithinRoot('/project/other/file.txt', posixRoot)).toBe(false);
    });

    it('should return false for a root path that is a sub-path of the path to check', () => {
      const parent = path.resolve('/project/root');
      const child = path.resolve('/project/root/sub');
      expect(isWithinRoot(child, parent)).toBe(true);
      expect(isWithinRoot(parent, child)).toBe(false);
    });
  });

  describe('fileExists', () => {
    it('should return true if the file exists', async () => {
      const testFile = writeTemp('exists.txt', 'content');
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

  // 【補足】isBinaryFile はファイル先頭を読み、NUL バイトや制御文字の割合でバイナリかどうかを判定する。
  // バイナリを誤ってテキストとしてモデルに渡すと、無意味な大量トークンを消費してしまう。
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

    it.each<[string, string | Buffer, boolean]>([
      ['should return false for an empty file', '', false],
      [
        'should return false for a typical text file',
        'Hello, world!\nThis is a test file with normal text content.',
        false,
      ],
      [
        'should return true for a file with many null bytes',
        // "He\0llo\0\0\0\0\0"
        // 【補足】上は下のバイト列の文字列表現（\0 = NUL バイト）。
        Buffer.from([
          0x48, 0x65, 0x00, 0x6c, 0x6f, 0x00, 0x00, 0x00, 0x00, 0x00,
        ]),
        true,
      ],
      [
        'should return true for a file with high percentage of non-printable ASCII',
        // AB\x01\x02\x03\x04\x05CD\x06
        // 【補足】上は下のバイト列の文字列表現（\x01 などは印字できない制御文字）。
        Buffer.from([
          0x41, 0x42, 0x01, 0x02, 0x03, 0x04, 0x05, 0x43, 0x44, 0x06,
        ]),
        true,
      ],
    ])('%s', async (_title, content, expected) => {
      actualNodeFs.writeFileSync(filePathForBinaryTest, content);
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(expected);
    });

    it('should return false if file access fails (e.g., ENOENT)', async () => {
      // Ensure the file does not exist
      // ファイルが存在しないことを確実にする（読めないときはバイナリ扱いせず false を返す）
      if (actualNodeFs.existsSync(filePathForBinaryTest)) {
        actualNodeFs.unlinkSync(filePathForBinaryTest);
      }
      expect(await isBinaryFile(filePathForBinaryTest)).toBe(false);
    });
  });

  // 【補足】BOM（Byte Order Mark）= ファイル先頭に付く、文字コードとバイト順を示す数バイト。
  // BOM があればそれで文字コードを確定し、無ければ UTF-8 として妥当か検証 → chardet で推定する。
  // 編集ツール（edit.ts）は読み込み時の文字コード・BOM 有無を保持して書き戻すので、ここが誤ると
  // ユーザーのファイルの文字コードを壊してしまう。
  describe('BOM detection and encoding', () => {
    let testDir: string;
    const BOM = {
      utf8: [0xef, 0xbb, 0xbf],
      utf16le: [0xff, 0xfe],
      utf16be: [0xfe, 0xff],
      utf32le: [0xff, 0xfe, 0x00, 0x00],
      utf32be: [0x00, 0x00, 0xfe, 0xff],
    };
    const withBom = (bom: number[], body: Buffer) =>
      Buffer.concat([Buffer.from(bom), body]);
    // Node has no UTF-16 BE / UTF-32 codecs: encode by hand (surrogate pairs
    // included for the emoji).
    //
    // 日本語
    // Node には UTF-16 BE / UTF-32 のエンコーダが無いので手作業でエンコードする
    // （絵文字のためのサロゲートペアも含めて正しく扱う）。
    // 【補足】UTF-16 BE は LE のバイト列を 2 バイトずつ入れ替える（swap16）。UTF-32 は
    // コードポイントを 4 バイト整数として順に書き込む。Array.from(text) は文字列をコードポイント単位で分割する。
    const utf16be = (text: string) => Buffer.from(text, 'utf16le').swap16();
    const utf32 = (text: string, littleEndian: boolean) => {
      const codePoints = Array.from(text, (char) => char.codePointAt(0)!);
      const buf = Buffer.alloc(codePoints.length * 4);
      codePoints.forEach((cp, i) =>
        littleEndian
          ? buf.writeUInt32LE(cp, i * 4)
          : buf.writeUInt32BE(cp, i * 4),
      );
      return buf;
    };
    const writeTestFile = async (name: string, data: string | Buffer) => {
      const filePath = path.join(testDir, name);
      await fsPromises.writeFile(filePath, data);
      return filePath;
    };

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

    describe('detectBOM', () => {
      it.each<[string, number[], ReturnType<typeof detectBOM>]>([
        [
          'should detect UTF-8 BOM',
          [0xef, 0xbb, 0xbf, 0x48, 0x65, 0x6c, 0x6c, 0x6f],
          { encoding: 'utf8', bomLength: 3 },
        ],
        [
          'should detect UTF-16 LE BOM',
          [0xff, 0xfe, 0x48, 0x00, 0x65, 0x00],
          { encoding: 'utf16le', bomLength: 2 },
        ],
        [
          'should detect UTF-16 BE BOM',
          [0xfe, 0xff, 0x00, 0x48, 0x00, 0x65],
          { encoding: 'utf16be', bomLength: 2 },
        ],
        [
          'should detect UTF-32 LE BOM',
          [0xff, 0xfe, 0x00, 0x00, 0x48, 0x00, 0x00, 0x00],
          { encoding: 'utf32le', bomLength: 4 },
        ],
        [
          'should detect UTF-32 BE BOM',
          [0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x48],
          { encoding: 'utf32be', bomLength: 4 },
        ],
        ['should return null for no BOM', [0x48, 0x65, 0x6c, 0x6c, 0x6f], null],
        ['should return null for empty buffer', [], null],
        ['should return null for partial BOM', [0xef, 0xbb], null], // Incomplete UTF-8 BOM （不完全な UTF-8 BOM）
      ])('%s', (_title, bytes, expected) => {
        expect(detectBOM(Buffer.from(bytes))).toEqual(expected);
      });
    });

    // 【補足】it.each は表形式（パラメタライズドテスト。JUnit の @ParameterizedTest に相当）で、
    // 各行の [テスト名, ファイル名, 書き込むデータ, 期待する文字列] ごとにテストを生成する。'%s' に先頭要素が入る。
    describe('readFileWithEncoding', () => {
      const text = 'Hello, 世界! 🌍';

      it.each<[string, string, string | Buffer, string]>([
        [
          'should read UTF-8 BOM file correctly',
          'utf8-bom.txt',
          withBom(BOM.utf8, Buffer.from(text, 'utf8')),
          text,
        ],
        [
          'should read UTF-16 LE BOM file correctly',
          'utf16le-bom.txt',
          withBom(BOM.utf16le, Buffer.from(text, 'utf16le')),
          text,
        ],
        [
          'should read UTF-16 BE BOM file correctly',
          'utf16be-bom.txt',
          withBom(BOM.utf16be, utf16be(text)),
          text,
        ],
        [
          'should read UTF-32 LE BOM file correctly',
          'utf32le-bom.txt',
          withBom(BOM.utf32le, utf32(text, true)),
          text,
        ],
        [
          'should read UTF-32 BE BOM file correctly',
          'utf32be-bom.txt',
          withBom(BOM.utf32be, utf32(text, false)),
          text,
        ],
        [
          'should read file without BOM as UTF-8',
          'no-bom.txt',
          'Hello, 世界!',
          'Hello, 世界!',
        ],
        ['should handle empty file', 'empty.txt', '', ''],
        [
          'should read GBK-encoded file with Chinese characters correctly',
          'gbk-chinese.txt',
          GBK_BYTES,
          GBK_TEXT,
        ],
      ])('%s', async (_title, name, data, expected) => {
        const filePath = await writeTestFile(name, data);
        expect(await readFileWithEncoding(filePath)).toBe(expected);
      });

      it('should read GBK-encoded file with mixed ASCII and Chinese correctly', async () => {
        // Needs enough Chinese content for chardet to reliably detect as GB18030/GBK
        // chardet が GB18030/GBK と確実に判定できるよう、十分な量の中国語が必要
        const filePath = await writeTestFile(
          'gbk-mixed.txt',
          iconvEncode(
            '// 这是注释内容用于测试\nhello你好世界测试中文编码检测\n函数返回值正确',
            'gbk',
          ),
        );

        const result = await readFileWithEncoding(filePath);
        expect(result).toContain('hello');
        expect(result).toContain('你好世界');
        expect(result).toContain('函数返回值正确');
      });
    });

    // 【補足】readFileWithEncodingInfo は内容に加えて「文字コード名」と「BOM の有無」を返す。
    // edit.ts / write_file はこの情報を使い、書き戻すときに元の文字コード・BOM を維持する。
    // 最初の it.each は、パスではなくバッファを直接デコードする decodeBufferWithEncodingInfo の確認。
    describe('readFileWithEncodingInfo', () => {
      it.each<[string, Buffer, boolean]>([
        [
          'should decode plain UTF-8 buffers without reading from a path',
          Buffer.from('Hello', 'utf8'),
          false,
        ],
        [
          'should decode UTF-8 BOM buffers without reading from a path',
          withBom(BOM.utf8, Buffer.from('Hello', 'utf8')),
          true,
        ],
      ])('%s', (_title, buffer, bom) => {
        expect(decodeBufferWithEncodingInfo(buffer)).toEqual({
          content: 'Hello',
          encoding: 'utf-8',
          bom,
        });
      });

      it.each<[string, string, string | Buffer, string, string, boolean]>([
        [
          'should return bom: false and encoding utf-8 for plain UTF-8 file',
          'info-utf8.txt',
          'Hello',
          'Hello',
          'utf-8',
          false,
        ],
        [
          'should return bom: true and encoding utf-8 for UTF-8 BOM file',
          'info-utf8-bom.txt',
          withBom(BOM.utf8, Buffer.from('Hello', 'utf8')),
          'Hello',
          'utf-8',
          true,
        ],
        [
          // Non-UTF-8 BOM should also be flagged so it is preserved on write-back
          // UTF-8 以外の BOM も bom: true として報告し、書き戻し時に BOM が保持されるようにする
          'should return bom: true and encoding utf-16le for UTF-16LE BOM file',
          'info-utf16le.txt',
          withBom(BOM.utf16le, Buffer.from('Hi', 'utf16le')),
          'Hi',
          'utf-16le',
          true,
        ],
        [
          'should return bom: false for GBK file (no BOM)',
          'info-gbk.txt',
          GBK_BYTES,
          GBK_TEXT,
          'gb18030',
          false,
        ],
      ])('%s', async (_title, name, data, content, encoding, bom) => {
        const filePath = await writeTestFile(name, data);
        const result = await readFileWithEncodingInfo(filePath);
        expect(result.content).toBe(content);
        expect(result.encoding).toBe(encoding);
        expect(result.bom).toBe(bom);
      });
    });

    describe('detectFileEncoding', () => {
      // `null` data: the file is never created.
      // データが `null` の行ではファイルを作らない（存在しないファイルの扱いを確認するため）。
      it.each<[string, string, string | Buffer | null, string]>([
        [
          'should detect UTF-8 for plain ASCII file',
          'ascii.txt',
          'Hello World',
          'utf-8',
        ],
        [
          'should detect UTF-8 for file with UTF-8 BOM',
          'utf8-bom-detect.txt',
          withBom(BOM.utf8, Buffer.from('Hello', 'utf8')),
          'utf-8',
        ],
        [
          // chardet detects GBK as 'gb18030' (its superset)
          // chardet は GBK を 'gb18030'（GBK の上位互換）として判定する
          'should detect GBK encoding for Chinese text in GBK',
          'gbk-detect.txt',
          GBK_BYTES,
          'gb18030',
        ],
        ['should return utf-8 for empty file', 'empty-detect.txt', '', 'utf-8'],
        [
          'should return utf-8 for non-existent file',
          'nonexistent-detect.txt',
          null,
          'utf-8',
        ],
      ])('%s', async (_title, name, data, expected) => {
        const filePath =
          data === null
            ? path.join(testDir, name)
            : await writeTestFile(name, data);
        expect(await detectFileEncoding(filePath)).toBe(expected);
      });
    });

    // 【補足】UTF-16/32 のテキストは ASCII 文字でも 0x00 を大量に含むので、BOM を見ずに判定すると
    // バイナリと誤判定してしまう。BOM があればテキストとして扱えることを確認する。
    describe('isBinaryFile with BOM awareness', () => {
      it.each<[string, string, Buffer, boolean]>([
        [
          'should not treat UTF-8 BOM file as binary',
          'utf8-bom-test.txt',
          withBom(BOM.utf8, Buffer.from('Hello, world!', 'utf8')),
          false,
        ],
        [
          'should not treat UTF-16 LE BOM file as binary',
          'utf16le-bom-test.txt',
          withBom(BOM.utf16le, Buffer.from('Hello, world!', 'utf16le')),
          false,
        ],
        [
          'should not treat UTF-16 BE BOM file as binary',
          'utf16be-bom-test.txt',
          withBom(BOM.utf16be, utf16be('Hello, world!')),
          false,
        ],
        [
          'should not treat UTF-32 LE BOM file as binary',
          'utf32le-bom-test.txt',
          withBom(BOM.utf32le, utf32('Hello', true)),
          false,
        ],
        [
          'should not treat UTF-32 BE BOM file as binary',
          'utf32be-bom-test.txt',
          withBom(BOM.utf32be, utf32('Hello', false)),
          false,
        ],
        [
          // PNG header + an IHDR chunk with null bytes
          // PNG ヘッダー + NUL バイトを含む IHDR チャンク（BOM ではないので本物のバイナリとして判定されるべき）
          'should still treat actual binary file as binary',
          'test.png',
          Buffer.concat([
            PNG_SIGNATURE,
            Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
          ]),
          true,
        ],
        [
          'should treat file with null bytes (no BOM) as binary',
          'null-bytes.bin',
          Buffer.from([
            0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64,
          ]),
          true,
        ],
      ])('%s', async (_title, name, data, expected) => {
        const filePath = await writeTestFile(name, data);
        expect(await isBinaryFile(filePath)).toBe(expected);
      });
    });
  });

  // 【補足】detectFileType の判定は大まかに次の順で行われる（詳細は fileUtils.ts 参照）:
  // 1. 拡張子で確定するもの（.ts 等のソース、.svg、.ipynb、既知のバイナリ拡張子）
  // 2. mime/lite による MIME 型（image/* や audio/* など。mime/lite に無い拡張子は独自の上書き表で補う）
  // 3. 上記で決まらなければ、ファイル先頭を読んでバイナリかどうかを推定する（isBinaryFile）
  // テストでは mockMimeGetType.mockReturnValueOnce で「次の 1 回の MIME 判定結果」を指定している。
  describe('detectFileType', () => {
    let filePathForDetectTest: string;

    beforeEach(() => {
      filePathForDetectTest = path.join(tempRootDir, 'detectType.tmp');
      // Default: create as a text file for isBinaryFile fallback
      // 既定では、isBinaryFile によるフォールバック判定用にテキストファイルとして作成しておく
      actualNodeFs.writeFileSync(filePathForDetectTest, 'Plain text content');
    });

    afterEach(() => {
      if (actualNodeFs.existsSync(filePathForDetectTest)) {
        actualNodeFs.unlinkSync(filePathForDetectTest);
      }
      vi.restoreAllMocks(); // Restore spies on actualNodeFs （actualNodeFs へのスパイを元に戻す）
    });

    // Mocks the next mime lookup, writes the file, classifies it, removes it.
    // 次の MIME 判定をモックし、ファイルを書き出して種別判定し、最後に削除するヘルパー。
    async function detectWritten(
      name: string,
      data: string | Buffer,
      mimeType: string | null,
    ) {
      mockMimeGetType.mockReturnValueOnce(mimeType);
      const filePath = writeTemp(name, data);
      try {
        return await detectFileType(filePath);
      } finally {
        actualNodeFs.unlinkSync(filePath);
      }
    }
    // Encrypted-volume sample: leading nulls and high bytes that trip
    // isBinaryFile (>30% non-printable and at least one null).
    //
    // 日本語
    // 暗号化ボリュームでの読み取りを模したサンプル: 先頭の NUL と上位バイト（0xff）により、
    // isBinaryFile がバイナリと判定する条件（印字不能文字が 30% 超、かつ NUL が 1 つ以上）を満たす。
    const looksBinary = () =>
      Buffer.from(
        Array.from({ length: 64 }, (_, i) => (i % 4 === 0 ? 0 : 0xff)),
      );

    // 【補足】.ts は mime/lite では動画形式 MPEG-TS（video/mp2t）と解釈されるため、
    // 拡張子で先にテキストと確定させないと TypeScript ファイルが動画扱いになる（fileUtils.ts の detectFileType 冒頭参照）。
    it('should detect typescript type by extension (ts, mts, cts, tsx)', async () => {
      expect(await detectFileType('file.ts')).toBe('text');
      expect(await detectFileType('file.test.ts')).toBe('text');
      expect(await detectFileType('file.mts')).toBe('text');
      expect(await detectFileType('vite.config.mts')).toBe('text');
      expect(await detectFileType('file.cts')).toBe('text');
      expect(await detectFileType('component.tsx')).toBe('text');
    });

    it.each<[string, string, string, string | Buffer]>([
      [
        'should detect image type by extension (png)',
        'image/png',
        'file.png',
        PNG_SIGNATURE,
      ],
      [
        'should keep empty image files classified as images',
        'image/png',
        'empty.png',
        '',
      ],
      [
        'should detect image type by extension (jpeg)',
        'image/jpeg',
        'file.jpg',
        Buffer.from([0xff, 0xd8, 0xff]),
      ],
      [
        'should detect a canonical image saved with a different image extension',
        'image/jpeg',
        'photo.jpg',
        PNG_SIGNATURE,
      ],
    ])('%s', async (_title, mimeType, name, data) => {
      expect(await detectWritten(name, data, mimeType)).toBe('image');
    });

    // 【補足】マジックバイトを確認しようとして fs.open が失敗（EACCES = 権限不足）しても、
    // MIME 型による「画像」判定を捨てずに維持することを確認する。
    it('should preserve image classification when image sniffing cannot open the file', async () => {
      const imagePath = path.join(tempRootDir, 'unreadable.png');
      mockMimeGetType.mockReturnValueOnce('image/png');
      vi.spyOn(fsPromises, 'open').mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      );

      expect(await detectFileType(imagePath)).toBe('image');
    });

    it('should detect svg type by extension', async () => {
      expect(await detectFileType('image.svg')).toBe('svg');
      expect(await detectFileType('image.icon.svg')).toBe('svg');
    });

    it.each<[string, string | null, string, string]>([
      [
        'should detect pdf type by extension',
        'application/pdf',
        'file.pdf',
        'pdf',
      ],
      [
        'should detect audio type by extension',
        'audio/mpeg',
        'song.mp3',
        'audio',
      ],
      [
        'should detect video type by extension',
        'video/mp4',
        'movie.mp4',
        'video',
      ],
      [
        // mime/lite's standard database has no .m4v entry, so the real lookup
        // returns null; the override map must still classify it as video
        // rather than letting it fall through to the binary content sampler.
        //
        // 日本語
        // mime/lite の標準データベースには .m4v の項目が無いので、本物の判定は null を返す。
        // それでも、独自の上書き表によって動画として分類し、バイナリ判定（内容のサンプリング）へ
        // 流れてしまわないようにしなければならない。
        'should detect .m4v as video even though mime/lite omits video/x-m4v',
        null,
        'tutorial.m4v',
        'video',
      ],
      [
        'should detect known binary extensions as binary (e.g. .zip)',
        'application/zip',
        'archive.zip',
        'binary',
      ],
      [
        'should detect known binary extensions as binary (e.g. .exe)',
        'application/octet-stream', // Common for .exe （.exe でよく返る MIME 型）
        'app.exe',
        'binary',
      ],
    ])('%s', async (_title, mimeType, fileName, expected) => {
      mockMimeGetType.mockReturnValueOnce(mimeType);
      expect(await detectFileType(fileName)).toBe(expected);
    });

    it.each([
      ['movie.mkv', 'video'],
      ['clip.avi', 'video'],
      ['song.flac', 'audio'],
      ['stream.aac', 'audio'],
    ] as const)(
      'should detect %s via the mime/lite override map as %s',
      async (fileName, expected) => {
        // Same mime/lite gap as .m4v: the standard database returns null for
        // these container extensions, so only the override map keeps a real
        // media file out of the binary content sampler.
        //
        // 日本語
        // .m4v と同じ mime/lite の抜けである: これらのコンテナ形式の拡張子に対して標準データベースは
        // null を返すので、本物のメディアファイルをバイナリ判定へ流さずに済むのは上書き表だけである。
        mockMimeGetType.mockReturnValueOnce(null);
        expect(await detectFileType(fileName)).toBe(expected);
      },
    );

    it('should use isBinaryFile for unknown extensions and detect as binary', async () => {
      mockMimeGetType.mockReturnValueOnce(false); // Unknown mime type （未知の MIME 型）
      // Create a file that isBinaryFile will identify as binary
      // isBinaryFile がバイナリと判定するファイルを作る（制御文字ばかりのバイト列）
      actualNodeFs.writeFileSync(
        filePathForDetectTest,
        Buffer.from([
          0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a,
        ]),
      );
      expect(await detectFileType(filePathForDetectTest)).toBe('binary');
    });

    it('should detect .ipynb as notebook', async () => {
      expect(await detectFileType('analysis.ipynb')).toBe('notebook');
    });

    it('should default to text if mime type is unknown and content is not binary', async () => {
      mockMimeGetType.mockReturnValueOnce(false); // Unknown mime type （未知の MIME 型）
      // filePathForDetectTest is already a text file by default from beforeEach
      // filePathForDetectTest は beforeEach により既定でテキストファイルになっている
      expect(await detectFileType(filePathForDetectTest)).toBe('text');
    });

    // 【補足】.dat は中身が何でもあり得る曖昧な拡張子なので、拡張子では決めず内容で判定する。
    // テキスト（PHP コード）ならテキスト、バイナリならバイナリになることを次の 2 テストで確認する。
    it('uses content detection for text-looking .dat files', async () => {
      const php = '<?php\nfunction handleRequest() {\n  return true;\n}\n';
      expect(await detectWritten('controller.dat', php, null)).toBe('text');
    });

    it('still treats binary-looking .dat files as binary', async () => {
      const data = Buffer.from([0x00, 0xff, 0x00]);
      expect(await detectWritten('payload.dat', data, null)).toBe('binary');
    });

    it('returns text for files with a text/* mime even when the content looks binary (issue #3964 encrypted FS)', async () => {
      // Frank-Shaw-FS reports `.cpp` / `.c` / `.h` source files on Windows
      // encrypted / DRM-protected file systems being misclassified as binary:
      // the OS surfaces encrypted bytes to `fs.open()` random-access reads, so
      // the 4 KB `isBinaryFile` heuristic sees nulls / non-printables. The
      // extension already declares a text mime, so trust it and skip the
      // content sample.
      //
      // 日本語
      // Frank-Shaw-FS の報告: Windows の暗号化／DRM 保護されたファイルシステム上で、`.cpp` / `.c` / `.h`
      // のソースファイルがバイナリと誤分類される。OS が `fs.open()` によるランダムアクセス読み取りに
      // 暗号化されたバイト列を返すため、先頭 4 KB を見る `isBinaryFile` のヒューリスティックが NUL や
      // 印字不能文字を検出してしまう。拡張子が既にテキストの MIME 型を示しているので、それを信頼し、
      // 内容のサンプリングは省略する。
      expect(
        await detectWritten('encrypted.cpp', looksBinary(), 'text/x-c'),
      ).toBe('text');
    });

    // 【補足】MIME 型が application/* でも、JavaScript・JSON・TOML のように中身がテキストの形式はテキスト扱いする。
    it('returns text for application/javascript and similar text-like application mimes', async () => {
      mockMimeGetType.mockReturnValueOnce('application/javascript');
      expect(await detectFileType('script.js')).toBe('text');
      mockMimeGetType.mockReturnValueOnce('application/json');
      expect(await detectFileType('data.json')).toBe('text');
      mockMimeGetType.mockReturnValueOnce('application/toml');
      expect(await detectFileType('config.toml')).toBe('text');
    });

    it('returns text for +xml and +json structured-data mime suffixes', async () => {
      // Covers e.g. application/atom+xml, application/ld+json,
      // application/rls-services+xml (Rust's registered mime).
      //
      // 日本語
      // 例えば application/atom+xml、application/ld+json、application/rls-services+xml
      // （.rs 拡張子に登録されている MIME 型）などが対象。
      // 【補足】.rs は本来 Rust のソースだが、mime/lite では rls-services+xml になる。末尾が +xml / +json
      // の構造化データ形式はテキストと見なすことで、結果的に正しくテキスト扱いになる。
      mockMimeGetType.mockReturnValueOnce('application/rls-services+xml');
      expect(await detectFileType('lib.rs')).toBe('text');
      mockMimeGetType.mockReturnValueOnce('application/ld+json');
      expect(await detectFileType('schema.jsonld')).toBe('text');
    });

    it('returns text for known source-code extensions even when content looks binary (mime/lite gap)', async () => {
      // `mime/lite`'s registry omits most languages (`.py`, `.kt`, `.go`,
      // `.rb`, `.swift`, ... return null). Without a curated extension
      // override, an encrypted-volume read whose 4 KB sample looks binary
      // would misclassify these even though the extension is unambiguous.
      //
      // 日本語
      // `mime/lite` の登録情報にはほとんどのプログラミング言語が載っていない（`.py`, `.kt`, `.go`,
      // `.rb`, `.swift` などは null を返す）。厳選した拡張子の上書き表が無ければ、暗号化ボリュームから
      // 読んだ先頭 4 KB がバイナリに見える場合、拡張子から明らかにテキストなのに誤分類されてしまう。
      for (const ext of ['.py', '.kt', '.go', '.rb', '.swift']) {
        expect(
          await detectWritten(`encrypted${ext}`, looksBinary(), null),
        ).toBe('text');
      }
    });

    it('returns text for extensionless build/config basenames (Dockerfile, Makefile, go.mod, …)', async () => {
      // Build / config / lockfile conventions carry no extension (or only an
      // ambiguous one like .mod): `path.extname` returns `''`, so the
      // extension allowlist misses them, and an encrypted-volume read whose
      // 4 KB sample looks binary would misclassify these even though the
      // basename is unambiguously text.
      //
      // 日本語
      // ビルド／設定／ロックファイルの慣習的なファイル名には拡張子が無い（あるいは .mod のような曖昧な
      // 拡張子しか無い）: `path.extname` は `''` を返すので拡張子の許可リストでは拾えず、暗号化ボリューム
      // から読んだ先頭 4 KB がバイナリに見える場合、ファイル名から明らかにテキストなのに誤分類されてしまう。
      // 【補足】そのため拡張子ではなくファイル名（basename）そのもので判定する一覧も持っている。
      for (const basename of [
        'Dockerfile',
        'Makefile',
        'Jenkinsfile',
        'go.mod',
        'package-lock.json',
        '.gitignore',
        'LICENSE',
      ]) {
        expect(await detectWritten(basename, looksBinary(), null)).toBe('text');
      }
    });

    it('still classifies files in BINARY_EXTENSIONS as binary even with text-looking content', async () => {
      // The extension overrides win-list must not weaken the existing
      // binary-extension pre-empt: a `.png` whose first bytes happen to be
      // ASCII is still binary because the extension is in BINARY_EXTENSIONS.
      //
      // 日本語
      // 拡張子の上書き（テキスト優先リスト）によって、既存の「バイナリ拡張子による先取り判定」を
      // 弱めてはならない: 先頭バイトがたまたま ASCII の `.png` でも、拡張子が BINARY_EXTENSIONS に
      // 含まれているのでバイナリのままである。
      expect(
        await detectWritten('looksLikeText.png', 'PNGheader plain text', null),
      ).toBe('binary');
    });
  });

  // 【補足】processSingleFileContent はこのファイルで最も重要なテスト対象。1 ファイルを読み、
  // 結果 ProcessedFileReadResult（llmContent = モデルへ渡す内容、returnDisplay = UI 表示用の短い説明、
  // error / errorType = 失敗時の情報）を返す。モデルの入力モダリティ（画像・PDF・音声・動画を直接
  // 受け取れるか）によって、ファイルをそのまま inlineData（base64）で渡すか、テキストの案内文にするかが変わる。
  // 以下のヘルパーで、モダリティ設定を変えた Config やファイル書き出し＋読み込みを簡潔に書けるようにしている。
  describe('processSingleFileContent', () => {
    type MediaPart = { text?: string; inlineData?: { data: string } };
    const withConfig = (overrides: Record<string, unknown>) =>
      ({ ...mockConfig, ...overrides }) as unknown as Config;
    const withModalities = (modalities: Record<string, boolean>) =>
      withConfig({ getContentGeneratorConfig: () => ({ modalities }) });
    const noModalities = withModalities({});
    // Vision without native PDF input: PDFs take the pdftotext path.
    // 画像入力には対応するが PDF を直接受け取れないモデル: PDF は pdftotext（テキスト抽出）経路を通る。
    const imageOnly = withModalities({ image: true });
    const nativePdf = withModalities({ image: true, pdf: true });

    const read = (
      filePath: string,
      config: Config = mockConfig,
      options?: ProcessSingleFileContentOptions,
    ) => processSingleFileContent(filePath, config, options);
    const readText = (
      content: string,
      config?: Config,
      options?: ProcessSingleFileContentOptions,
    ) => {
      actualNodeFs.writeFileSync(testTextFilePath, content);
      return read(testTextFilePath, config, options);
    };
    // Writes a temp file behind a sticky mime lookup, then reads it.
    // MIME 判定を固定（mockReturnValue で以後ずっと同じ値）したうえで一時ファイルを書き出し、読み込む。
    const readMedia = (
      name: string,
      data: string | Buffer,
      mimeType: string | null,
      config?: Config,
      options?: ProcessSingleFileContentOptions,
    ) => {
      const filePath = writeTemp(name, data);
      mockMimeGetType.mockReturnValue(mimeType);
      return read(filePath, config, options);
    };
    const readFakePng = (
      config?: Config,
      options?: ProcessSingleFileContentOptions,
    ) => readMedia('image.png', PNG_SIGNATURE, 'image/png', config, options);
    const writePng = (
      filePath: string,
      width: number,
      height: number,
      options?: PngOptions,
    ) =>
      sharp({ create: { width, height, channels: 3, background: '#306090' } })
        .png(options)
        .toFile(filePath);
    // 【補足】画像などを「そのまま」モデルに渡した場合の期待形: base64 化したバイト列と MIME 型、表示名を持つ inlineData。
    const expectInline = (
      result: ProcessedFileReadResult,
      bytes: string | Buffer,
      mimeType: string,
      displayName: string,
    ) =>
      expect(result.llmContent).toEqual({
        inlineData: {
          data: Buffer.from(bytes).toString('base64'),
          mimeType,
          displayName,
        },
      });
    // 【補足】バイナリファイルは内容を渡さず案内文だけを返し、エラー扱いにはしない（error は undefined）。
    const expectSkippedBinary = (
      result: ProcessedFileReadResult,
      name: string,
    ) => {
      expect(result.llmContent).toContain(
        'Cannot display content of binary file',
      );
      expect(result.returnDisplay).toContain(`Skipped binary file: ${name}`);
      expect(result.error).toBeUndefined();
    };

    // 【補足】モダリティは Config.getEffectiveInputModalities()（実際に有効な入力形式）を優先して参照し、
    // 古い経路 getContentGeneratorConfig() は呼ばないこと（呼ぶとジェネレーターの初期化が走る）を確認する。
    it('uses the effective getter without consulting generator configuration', async () => {
      const bytes = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#306090' },
      })
        .gif()
        .toBuffer();
      const generator = vi.fn(() => {
        throw new Error('must not initialize a generator');
      });
      const config = withConfig({
        getEffectiveInputModalities: () => ({ image: true, pdf: true }),
        getContentGeneratorConfig: generator,
      });
      const image = await readMedia(
        'effective.gif',
        bytes,
        'image/gif',
        config,
      );
      expectInline(image, bytes, 'image/gif', 'effective.gif');
      const pdf = await readMedia(
        'effective.pdf',
        '%PDF-1.7',
        'application/pdf',
        config,
      );
      expectInline(pdf, '%PDF-1.7', 'application/pdf', 'effective.pdf');
      expect(generator).not.toHaveBeenCalled();
    });

    // 【補足】effective 側が「未対応」（空 or false）なら、古い設定で有効になっていても画像・PDF を渡さない。
    // 優先順位が逆だと、実際には画像を受け取れないモデルに画像を送り、API エラーになる。
    it.each([{}, { image: false, pdf: false }])(
      'keeps effective %j authoritative over enabled legacy modalities',
      async (modalities) => {
        const config = withConfig({
          getEffectiveInputModalities: () => modalities,
          getContentGeneratorConfig: () => ({
            modalities: { image: true, pdf: true },
          }),
        });
        const image = await readFakePng(config);
        expect(image.llmContent).toContain('Unsupported image');
        expect(JSON.stringify(image.llmContent)).not.toContain('inlineData');
        const pdf = await readMedia(
          'disabled.pdf',
          '%PDF-1.7',
          'application/pdf',
          config,
        );
        expect(pdf.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(JSON.stringify(pdf.llmContent)).not.toContain('inlineData');
      },
    );

    // 【補足】getEffectiveInputModalities を持たない古い形の Config（部分的なモック等）では、
    // 従来どおり getContentGeneratorConfig().modalities を見る後方互換の経路を確認する。
    it('retains legacy partial Config media reads when the effective getter is absent', async () => {
      const bytes = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#306090' },
      })
        .gif()
        .toBuffer();
      const config = withModalities({ image: true, pdf: true });
      expectInline(
        await readMedia('legacy.gif', bytes, 'image/gif', config),
        bytes,
        'image/gif',
        'legacy.gif',
      );
      expectInline(
        await readMedia('legacy.pdf', '%PDF-1.7', 'application/pdf', config),
        '%PDF-1.7',
        'application/pdf',
        'legacy.pdf',
      );
    });

    beforeEach(() => {
      // Default: renderer unavailable, so PDF reads fall back to the text path
      // unless a test opts into rendering. Set after the global resetAllMocks.
      //
      // 日本語
      // 既定ではレンダラ（PDF → 画像変換）は使えない設定にする。テストが明示的に描画を有効にしない限り、
      // PDF の読み込みはテキスト経路へフォールバックする。外側の resetAllMocks の後に設定している。
      mockRender.mockResolvedValue({
        success: false,
        error: 'pdftoppm unavailable (test default)',
      });
      // Ensure files exist for statSync checks before readFile might be mocked
      // 【注意: 実装との差異】コメントは「ファイルが存在することを保証する」とあるが、実際の処理は
      // 既存のテスト用ファイルを削除している（各テストが必要なファイルを自分で書き出す前提で、前の状態を消す）。
      for (const filePath of [
        testTextFilePath,
        testImageFilePath,
        testPdfFilePath,
        testBinaryFilePath,
      ]) {
        if (actualNodeFs.existsSync(filePath))
          actualNodeFs.unlinkSync(filePath);
      }
    });

    // 【補足】サンドボックス（シェル実行を隔離する設定）が有効な場合、PDF 処理のためにホスト側の
    // 外部コマンド（pdfinfo / pdftotext / pdftoppm）を起動してはならない。起動前に明確なエラーで拒否し、
    // execFile もレンダラも一切呼ばれないことを確認する（サンドボックスの抜け道を作らないため）。
    it.each([undefined, '1-2'])(
      'rejects sandbox PDF processing before invoking host helpers (pages=%s)',
      async (pages) => {
        actualNodeFs.writeFileSync(testPdfFilePath, '%PDF-1.4\n');
        const config = withConfig({
          getShellExecutionSandbox: () => ({
            workspace: tempRootDir,
            installation: '/installation',
            state: '/state',
            filesystem: 'workspace-write',
            network: 'closed',
          }),
        });
        const result = await read(testPdfFilePath, config, {
          fileType: 'pdf',
          pages,
        });
        expect(result.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.error).toContain('sandboxed Shell');
        expect(execFile).not.toHaveBeenCalled();
        expect(mockRender).not.toHaveBeenCalled();
      },
    );

    // 【補足】テキストは内容がそのまま llmContent になり、切り詰め等が無ければ returnDisplay は空文字。
    // （'\\n' は文字列リテラル上のエスケープで、実際の値はバックスラッシュ + n の 2 文字。改行ではない。）
    it('should read a text file successfully', async () => {
      const content = 'Line 1\\nLine 2\\nLine 3';
      const result = await readText(content);
      expect(result.llmContent).toBe(content);
      expect(result.returnDisplay).toBe('');
      expect(result.error).toBeUndefined();
    });

    it('should handle file not found', async () => {
      const result = await read(nonexistentFilePath);
      expect(result.error).toContain('File not found');
      expect(result.returnDisplay).toContain('File not found');
    });

    it('should handle read errors for text files', async () => {
      const readError = new Error('Simulated read error');
      vi.spyOn(fsService, 'readTextFile').mockRejectedValueOnce(readError);

      // File must exist for the initial stat
      // 最初の stat のためにファイルは存在していなければならない（読み込みだけを失敗させる）
      const result = await readText('content');
      expect(result.error).toContain('Simulated read error');
      expect(result.returnDisplay).toContain('Simulated read error');
    });

    // 【補足】ACP 経由などのファイルシステムサービスは、Error インスタンスではなく JSON-RPC 形式の
    // 素のオブジェクト（{ code, message, data }）を reject することがある。そのまま文字列化すると
    // "[object Object]" になって原因が分からないので、message を取り出して表示することを確認する。
    it('should surface messages from plain object text read errors', async () => {
      vi.spyOn(fsService, 'readTextFile').mockRejectedValueOnce({
        code: -32603,
        message:
          'path escapes workspace: /root/.qwen/skills/dataworks-di-data-processor/instructions/interaction_norms.md',
        data: { errorKind: 'path_outside_workspace', status: 400 },
      });

      const result = await readText('content');

      expect(result.error).toContain('path escapes workspace');
      expect(result.returnDisplay).toContain('path escapes workspace');
      expect(result.error).not.toContain('[object Object]');
      expect(result.returnDisplay).not.toContain('[object Object]');
    });

    it('should surface messages from plain object notebook read errors', async () => {
      const notebookPath = writeTemp('analysis.ipynb', '{}');
      vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce({
        code: -32603,
        message: 'notebook is outside allowed roots',
        data: { errorKind: 'path_outside_workspace', status: 400 },
      });

      const result = await read(notebookPath);

      expect(result.error).toContain('notebook is outside allowed roots');
      expect(result.returnDisplay).toContain('Error reading notebook');
      expect(result.llmContent).toContain('notebook is outside allowed roots');
      expect(result.error).not.toContain('[object Object]');
      expect(result.llmContent).not.toContain('[object Object]');
    });

    it('should handle read errors for image/pdf files', async () => {
      const readError = new Error('Simulated image read error');
      vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(readError);

      const result = await readFakePng();
      expect(result.error).toContain('Simulated image read error');
      expect(result.returnDisplay).toContain('Simulated image read error');
    });

    // 【補足】呼び出し側が既に種別を判定済み（options.fileType）なら、それを信頼して再判定しない。
    // 中身がテキストでも 'image' 指定なら画像として処理されるので、llmContent はテキストのままにならない。
    it('honors an explicitly provided file type without re-detecting content', async () => {
      const result = await readMedia(
        'image.png',
        'plain text content',
        'image/png',
        mockConfig,
        { fileType: 'image' },
      );

      expect(result.llmContent).not.toBe('plain text content');
      expect(result.error).toBeUndefined();
    });

    it('omits provider-unsupported image formats instead of forwarding raw bytes (#9291)', async () => {
      // A MIME type the endpoint cannot safely consume (image/heic on
      // Responses-compatible routes) must not be forwarded verbatim: the
      // provider's 400 aborts the whole session. The read must stay in-band —
      // a text notice, no inline image, no error.
      //
      // 日本語
      // エンドポイントが安全に扱えない MIME 型（Responses 互換経路での image/heic など）は、そのまま
      // 転送してはならない: プロバイダーが 400 を返すとセッション全体が中断してしまう。読み込みは
      // 通常の結果として完結させる — テキストの案内文を返し、inline 画像は含めず、エラーにもしない。
      const bytes = 'not decodable heic bytes';
      const result = await readMedia('photo.heic', bytes, 'image/heic');

      expect(result.error).toBeUndefined();
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('image/heic');
      expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
    });

    it.each([
      [
        'keeps provider-unsupported images inline for the vision bridge',
        'photo.heic',
        'heic bytes for bridge',
        'image/heic',
      ],
      [
        'keeps undecodable images inline for the vision bridge',
        'corrupt.png',
        'not a png',
        'image/png',
      ],
      [
        'keeps corrupt GIF bytes inline for the vision bridge',
        'broken.gif',
        'not a real gif',
        'image/gif',
      ],
    ])('%s', async (_title, name, bytes, mimeType) => {
      // 【補足】vision ブリッジ（画像非対応モデルの代わりに別の画像対応モデルに画像を読ませる仕組み）向けに
      // preserveUnsupportedImage=true を指定した場合は、未対応形式や壊れた画像でも生バイトのまま inline で返す
      // （判断はブリッジ側に任せる）。noModalities = 主モデルは画像を受け取れない設定。
      const result = await readMedia(name, bytes, mimeType, noModalities, {
        preserveUnsupportedImage: true,
      });
      expectInline(result, bytes, mimeType, name);
    });

    // 【補足】画像は「概要（overview）」として JPEG に再エンコードされ、1 つ目の Part にサイズ情報と
    // 拡大ツール（zoom_image）の使い方のヒント、2 つ目の Part に inlineData の画像が入る。
    it('should process an image file', async () => {
      await writePng(testImageFilePath, 20, 10);
      mockMimeGetType.mockReturnValue('image/png');
      const result = await read(testImageFilePath);
      const parts = result.llmContent as Part[];
      expect(parts[0]).toEqual({
        // The shared stub declares tool_search and defers zoom_image, so the
        // hint takes the bridge form: review through tool_search, invoke
        // through tool_call.
        //
        // 日本語
        // 共通のスタブは tool_search を宣言し、zoom_image を遅延ツール（deferred）にしているので、
        // ヒントは橋渡しの形になる: tool_search で確認し、tool_call 経由で呼び出す。
        // 【補足】遅延ツール = 最初はモデルに定義を送らず、tool_search で探してから使うツール（トークン節約のため）。
        text:
          'Image overview: 20x10; oriented source: 20x10.' +
          ' If details are too small, review zoom_image with tool_search and' +
          ' invoke it through tool_call, with coordinates normalized from 0 to 1000.',
      });
      expect(parts[1]).toEqual({
        inlineData: {
          mimeType: 'image/jpeg',
          data: expect.any(String),
          displayName: 'image.png',
        },
      });
      const metadata = await sharp(
        Buffer.from(parts[1]!.inlineData!.data!, 'base64'),
      ).metadata();
      expect(metadata).toMatchObject({ width: 20, height: 10 });
      expect(result.returnDisplay).toContain('Read image file: image.png');
    });

    it.each<{
      codeModeOnly: boolean;
      declared: string[];
      deferred: string[];
      bindings: string[];
      hint: string;
    }>([
      {
        codeModeOnly: false,
        declared: ['read_file', 'tool_search'],
        deferred: [],
        bindings: [],
        hint: '',
      },
      {
        codeModeOnly: false,
        declared: ['read_file', 'tool_search'],
        deferred: ['zoom_image'],
        bindings: [],
        hint:
          ' If details are too small, review zoom_image with tool_search and' +
          ' invoke it through tool_call, with coordinates normalized from 0 to 1000.',
      },
      {
        codeModeOnly: false,
        declared: ['read_file', 'zoom_image'],
        deferred: [],
        bindings: [],
        hint: ' If details are too small, call zoom_image with coordinates normalized from 0 to 1000.',
      },
      {
        codeModeOnly: true,
        declared: ['exec'],
        deferred: [],
        bindings: [],
        hint: '',
      },
      {
        codeModeOnly: true,
        declared: ['exec'],
        deferred: [],
        bindings: ['zoom_image'],
        hint: ' If details are too small, call tools.zoom_image with coordinates normalized from 0 to 1000.',
      },
    ])(
      // 【補足】ヒントには「モデルから実際に見える／呼べる形の」ツールだけを書く。表の各行は次のケース:
      // 1. zoom_image が無い → ヒント無し、2. 遅延ツール → tool_search + tool_call の案内、
      // 3. 直接宣言 → そのまま呼ぶ案内、4. コードモードで束縛（binding）無し → ヒント無し、
      // 5. コードモードで束縛あり → tools.zoom_image を呼ぶ案内（コードモード = モデルがコード経由でツールを呼ぶ方式）。
      // 存在しないツールを案内すると、モデルが呼べない関数を呼ぼうとして失敗する。
      'uses only exposed tools for image guidance: $declared, code mode $codeModeOnly',
      async ({ codeModeOnly, declared, deferred, bindings, hint }) => {
        await writePng(testImageFilePath, 20, 10);
        mockMimeGetType.mockReturnValue('image/png');
        const result = await read(
          testImageFilePath,
          withConfig({
            getCodeModeOnly: () => codeModeOnly,
            getToolRegistry: () => ({
              getFunctionDeclarations: () => declared.map((name) => ({ name })),
              getDeferredToolSummary: () => deferred.map((name) => ({ name })),
              getCodeModeBindingPlan: () => ({
                bindings: bindings.map((name) => ({ name })),
                collisions: [],
              }),
            }),
          }),
        );
        const parts = result.llmContent as Part[];
        expect(parts[0]).toEqual({
          text: `Image overview: 20x10; oriented source: 20x10.${hint}`,
        });
        expect(parts[1].inlineData?.mimeType).toBe('image/jpeg');
      },
    );

    it('points the zoom hint at tools.zoom_image in CodeModeOnly', async () => {
      await writePng(testImageFilePath, 20, 10);
      mockMimeGetType.mockReturnValue('image/png');

      const result = await read(
        testImageFilePath,
        withConfig({ getCodeModeOnly: () => true }),
      );

      const parts = result.llmContent as Part[];
      expect(parts[0]).toEqual({
        text:
          'Image overview: 20x10; oriented source: 20x10. ' +
          'If details are too small, call tools.zoom_image with ' +
          'coordinates normalized from 0 to 1000.',
      });
    });

    // 【補足】無圧縮で約 10MB を超える大きな PNG でも、エラーにせず縮小した概要を返すこと。
    // 概要は 9MB 以下・長辺 1568px 以下、さらに 28px 四方のタイル数でも 1568 以下に収まることを確認する
    // （モデルの画像トークン数の上限を意識した制約と思われる【推測】）。
    it('returns a bounded overview when a PNG exceeds the old data URI limit', async () => {
      const largeImagePath = path.join(tempRootDir, 'large.png');
      await writePng(largeImagePath, 2200, 1800, { compressionLevel: 0 });
      expect(actualNodeFs.statSync(largeImagePath).size).toBeGreaterThan(
        9.9 * MB,
      );
      mockMimeGetType.mockReturnValue('image/png');

      const result = await read(largeImagePath);

      expect(result.error).toBeUndefined();
      const parts = result.llmContent as Part[];
      const overview = parts[1]!.inlineData!;
      const metadata = await sharp(
        Buffer.from(overview.data!, 'base64'),
      ).metadata();
      expect(overview.mimeType).toBe('image/jpeg');
      expect(Buffer.from(overview.data!, 'base64').length).toBeLessThanOrEqual(
        9 * MB,
      );
      expect(Math.max(metadata.width!, metadata.height!)).toBeLessThanOrEqual(
        1568,
      );
      expect(
        Math.ceil(metadata.width! / 28) * Math.ceil(metadata.height! / 28),
      ).toBeLessThanOrEqual(1568);
    });

    // 【補足】100MB を超える画像はデコード（メモリ展開）する前に拒否する。truncate で中身の無い巨大ファイルを
    // 作るので、実際に 100MB 書き込まずに済む。巨大画像のデコードでプロセスのメモリが枯渇するのを防ぐ。
    it('rejects canonical image sources above 100 MB before decoding', async () => {
      const oversizedPath = path.join(tempRootDir, 'oversized.png');
      const handle = await fsPromises.open(oversizedPath, 'w');
      await handle.truncate(100 * MB + 1);
      await handle.close();
      mockMimeGetType.mockReturnValue('image/png');

      const result = await read(oversizedPath);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).toContain('100 MB source limit');
    });

    // 【補足】拡張子は .png だが中身がテキストなら、画像として壊れたデータを送らずテキストとして読む。
    it('reads text-looking corrupt canonical image content as text', async () => {
      const text = 'not a real png';
      const result = await readMedia('corrupt.png', text, 'image/png');

      expect(result.llmContent).toBe(text);
      expect(result.error).toBeUndefined();
    });

    // 【補足】アニメーション WebP は概要（静止画 JPEG）に変換できないので、失敗にせず元のバイト列をそのまま渡す。
    it('forwards an animated canonical image verbatim instead of failing the read', async () => {
      const animatedPath = path.join(tempRootDir, 'animated.webp');
      await sharp(TWO_FRAME_GIF, { animated: true })
        .webp()
        .toFile(animatedPath);
      mockMimeGetType.mockReturnValue('image/webp');

      const result = await read(animatedPath);

      const onDisk = await fsPromises.readFile(animatedPath);
      expect(result.error).toBeUndefined();
      expectInline(result, onDisk, 'image/webp', 'animated.webp');
      expect(result.returnDisplay).toContain('Read image file: animated.webp');
    });

    // 【補足】拡張子と実際の中身が食い違う場合（.png なのに GIF、または正体不明のバイト列）は、
    // 誤った MIME 型で送ってプロバイダーエラーになるのを避けるため、バイナリとしてスキップする。
    it.each<[string, string, string | Buffer]>([
      [
        'omits non-canonical content behind a canonical extension (#9291)',
        'mismatch.png',
        TWO_FRAME_GIF,
      ],
      [
        'rejects unrecognized binary content behind an image extension',
        'garbage.png',
        Buffer.from([0x00, 0x01, 0x02, 0x03]),
      ],
      [
        'rejects two-byte content behind an image extension as binary',
        'tiny.png',
        'hi',
      ],
    ])('%s', async (_title, name, data) => {
      expectSkippedBinary(await readMedia(name, data, 'image/png'), name);
    });

    it('rejects ZIP containers behind an image extension', async () => {
      const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
      const result = await readMedia('archive.png', zip, 'image/png');

      expectSkippedBinary(result, 'archive.png');
      expect(typeof result.llmContent).toBe('string');
      expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
    });

    const imageExtensions = [
      { extension: 'png', mimeType: 'image/png' },
      { extension: 'jpg', mimeType: 'image/jpeg' },
      { extension: 'gif', mimeType: 'image/gif' },
      { extension: 'webp', mimeType: 'image/webp' },
    ];

    // 【補足】画像の拡張子が付いているが中身が JSON テキストのファイル（例: 一部ツールが出力するスクリーンショットの
    // メタデータ）は、テキストとしてそのまま読む。
    it.each(imageExtensions)(
      'reads text content behind a .$extension extension as text',
      async ({ extension, mimeType }) => {
        const json = '{"meta":{"format":"png"},"data":"not-a-real-image"}';
        const name = `screenshot.${extension}`;
        const result = await readMedia(name, json, mimeType);

        expect(result.llmContent).toBe(json);
        expect(result.returnDisplay).toBe('');
        expect(result.error).toBeUndefined();
      },
    );

    it.each(imageExtensions)(
      'reads BOM-prefixed UTF-16 text behind a .$extension extension as text',
      async ({ extension, mimeType }) => {
        const text = 'text saved with the wrong extension';
        const result = await readMedia(
          `notes.${extension}`,
          Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(text, 'utf16le'),
          ]),
          mimeType,
        );

        expect(result.llmContent).toBe(text);
        expect(result.returnDisplay).toBe('');
        expect(result.error).toBeUndefined();
      },
    );

    // 【補足】EXIF の orientation=6（90 度回転して表示すべき写真）を反映し、60x40 の画像を 40x60 として
    // 説明・描画すること。反映しないと、スマホ写真などが横倒しのままモデルに渡る。
    it('applies EXIF orientation before describing and rendering an overview', async () => {
      const orientedPath = path.join(tempRootDir, 'oriented.jpg');
      await sharp({
        create: { width: 60, height: 40, channels: 3, background: '#306090' },
      })
        .jpeg()
        .withMetadata({ orientation: 6 })
        .toFile(orientedPath);
      mockMimeGetType.mockReturnValue('image/jpeg');

      const result = await read(orientedPath);
      const parts = result.llmContent as Part[];
      const metadata = await sharp(
        Buffer.from(parts[1]!.inlineData!.data!, 'base64'),
      ).metadata();

      expect(parts[0]?.text).toContain('oriented source: 40x60');
      expect(metadata).toMatchObject({ width: 40, height: 60 });
    });

    // 【補足】JPEG は透明度（アルファ）を持てないので、透明部分を白背景に合成（flatten）すること。
    // 合成しないと透明部分が黒くなり、モデルが内容を誤認する。中央ピクセルが白 [255,255,255] かを確認する。
    it('flattens transparent overview pixels onto white', async () => {
      const transparentPath = path.join(tempRootDir, 'transparent.webp');
      await sharp({
        create: {
          width: 20,
          height: 20,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .webp()
        .toFile(transparentPath);
      mockMimeGetType.mockReturnValue('image/webp');

      const result = await read(transparentPath);
      const parts = result.llmContent as Part[];
      const { data, info } = await sharp(
        Buffer.from(parts[1]!.inlineData!.data!, 'base64'),
      )
        .raw()
        .toBuffer({ resolveWithObject: true });
      const center =
        (Math.floor(info.height / 2) * info.width +
          Math.floor(info.width / 2)) *
        info.channels;

      expect(Array.from(data.subarray(center, center + 3))).toEqual([
        255, 255, 255,
      ]);
    });

    it('keeps animated GIF image bytes unchanged', async () => {
      // A real, decodable GIF: forwarded verbatim (never re-encoded).
      // 実際にデコード可能な GIF: そのまま転送する（再エンコードは決してしない）。
      const result = await readMedia(
        'animation.gif',
        TWO_FRAME_GIF,
        'image/gif',
      );
      expectInline(result, TWO_FRAME_GIF, 'image/gif', 'animation.gif');
    });

    // 【補足】#9291 系の回帰テスト: プロバイダーが受け付けない／デコードできない画像を送ると 400 エラーで
    // セッションが中断するため、壊れた GIF や BMP は inline にせずテキストの案内文で返す。
    it('omits a corrupt GIF instead of forwarding undecodable bytes (#9291)', async () => {
      const gif = 'not a real gif';
      const result = await readMedia('broken.gif', gif, 'image/gif');

      expect(result.error).toBeUndefined();
      expect(typeof result.llmContent).toBe('string');
      expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
    });

    it('omits BMP image bytes the provider cannot safely consume (#9291)', async () => {
      const bytes = 'unchanged image bytes';
      const result = await readMedia('bitmap.bmp', bytes, 'image/bmp');

      expect(result.error).toBeUndefined();
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('image/bmp');
    });

    // 【補足】モデルが画像入力に対応していなければ、画像を送らず「未対応」の案内文を返す（UI には「スキップ」と表示）。
    it('should reject image files when model does not support image', async () => {
      const result = await readFakePng(noModalities);
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('Unsupported image file');
      expect(result.llmContent).toContain('does not support image input');
      expect(result.returnDisplay).toContain('Skipped image file');
    });

    describe('omni delivery gating', () => {
      // Exercises the omni-vs-legacy decision in processSingleFileContent:
      // enablement gate → delivery-active gate → content pre-sniff → per-
      // modality config. The pipeline itself is mocked (index.test.ts owns
      // it); what is pinned here is WHICH path a file takes.
      //
      // 日本語
      // processSingleFileContent における「omni 経路か従来経路か」の判定を検証する:
      // 有効化の判定 → 配信が有効か（delivery-active）の判定 → 内容の事前判定（pre-sniff）→
      // モダリティごとの設定、の順。パイプライン自体はモックしている（その検証は index.test.ts が担当）。
      // ここで固定しているのは、ファイルが *どちらの* 経路を通るかである。
      // 【補足】omni 経路 = メディアを OSS などにアップロードし、URI（fileData）でモデルに渡す方式。
      // 従来経路 = バイト列を base64 で inlineData に埋め込む方式（大きなファイルには不向き）。
      function omniConfig(overrides: Record<string, unknown> = {}): Config {
        return withConfig({
          isOmniEnabled: () => true,
          loadOmniMediaReader: () => import('../omni/index.js'),
          getContentGeneratorConfig: () => ({
            modalities: { image: true, audio: true, video: true },
          }),
          ...overrides,
        });
      }
      const readClip = (bytes: string, config = omniConfig()) =>
        readMedia('clip.mp4', bytes, 'video/mp4', config);

      beforeEach(() => {
        omniGateMocks.isOmniDeliveryActive.mockReturnValue(true);
        omniGateMocks.readMediaViaOmniDelivery.mockResolvedValue({
          llmContent: {
            fileData: { fileUri: 'oss://bucket/key', mimeType: 'video/mp4' },
          },
          returnDisplay: 'Delivered via omni upload.',
        });
      });

      it('routes a sniff-confirmed video through readMediaViaOmniDelivery', async () => {
        omniGateMocks.sniffFileModality.mockResolvedValue('video');

        const result = await readClip('fake mp4');

        expect(omniGateMocks.readMediaViaOmniDelivery).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: path.join(tempRootDir, 'clip.mp4'),
            expectedModality: 'video',
          }),
        );
        expect(result.returnDisplay).toBe('Delivered via omni upload.');
      });

      it('falls back to the legacy inline path when the sniff disagrees with the extension', async () => {
        // A file whose bytes sniff as a DIFFERENT modality than its
        // extension suggests must take the legacy path (inline under its
        // extension-derived type), not the fail-closed pipeline.
        //
        // 日本語
        // バイト列を判定した結果が、拡張子から想定されるのと *異なる* モダリティだったファイルは、
        // 失敗時に閉じる（fail-closed）パイプラインではなく、従来経路（拡張子から決めた型で inline）を通らなければならない。
        omniGateMocks.sniffFileModality.mockResolvedValue(null);

        const result = await readClip('small bytes');

        expect(omniGateMocks.readMediaViaOmniDelivery).not.toHaveBeenCalled();
        const content = result.llmContent as Part;
        expect(content.inlineData?.mimeType).toBe('video/mp4');
      });

      it('never sniffs or delivers when the modality is disabled in config', async () => {
        const result = await readClip(
          'fake mp4',
          omniConfig({
            getContentGeneratorConfig: () => ({
              modalities: { video: false },
            }),
          }),
        );

        expect(omniGateMocks.sniffFileModality).not.toHaveBeenCalled();
        expect(omniGateMocks.readMediaViaOmniDelivery).not.toHaveBeenCalled();
        expect(result.returnDisplay).toContain('Skipped video file');
      });

      it('takes the legacy path when omni delivery is not active for the endpoint', async () => {
        omniGateMocks.isOmniDeliveryActive.mockReturnValue(false);

        const result = await readClip('small bytes');

        expect(omniGateMocks.readMediaViaOmniDelivery).not.toHaveBeenCalled();
        const content = result.llmContent as Part;
        expect(content.inlineData?.mimeType).toBe('video/mp4');
      });

      it('bypasses the 100 MB image source cap when omni takes the file', async () => {
        // The cap protects the overview DECODER; the omni path uploads
        // original bytes without decoding and enforces its own ceiling, so
        // an over-cap image must delegate to omni delivery instead of being
        // rejected. Sparse file: only the stat size matters — the mocked
        // pipeline never reads the bytes.
        //
        // 日本語
        // 100MB の上限は概要画像の *デコーダ* を守るためのもの。omni 経路は元のバイト列をデコードせずに
        // アップロードし、独自の上限を課すので、上限を超えた画像は拒否せず omni 配信に委ねなければならない。
        // スパースファイル（中身を確保せずサイズだけ大きいファイル）を使う: 重要なのは stat のサイズだけで、
        // モックしたパイプラインはバイト列を読まない。
        const imagePath = writeTemp('huge.png', Buffer.alloc(0));
        actualNodeFs.truncateSync(imagePath, 101 * MB);
        mockMimeGetType.mockReturnValue('image/png');
        omniGateMocks.sniffFileModality.mockResolvedValue('image');
        omniGateMocks.readMediaViaOmniDelivery.mockResolvedValue({
          llmContent: {
            fileData: { fileUri: 'oss://bucket/key', mimeType: 'image/png' },
          },
          returnDisplay: 'Delivered via omni upload.',
        });

        const result = await read(imagePath, omniConfig());

        expect(result.error).toBeUndefined();
        expect(result.returnDisplay).toBe('Delivered via omni upload.');
        expect(omniGateMocks.readMediaViaOmniDelivery).toHaveBeenCalledWith(
          expect.objectContaining({
            filePath: imagePath,
            expectedModality: 'image',
          }),
        );
      });
    });

    // 【補足】以下 3 つは preserveUnsupportedImage（vision ブリッジ用フラグ）の効く範囲の確認:
    // 画像だけを残し、フラグ無しの通常のエージェント読み込みや、画像以外（音声）には影響しない。
    it('keeps image inline when preserveUnsupportedImage is true', async () => {
      await writePng(testImageFilePath, 8, 8);
      mockMimeGetType.mockReturnValue('image/png');

      const result = await read(testImageFilePath, noModalities, {
        preserveUnsupportedImage: true,
      });
      expect(typeof result.llmContent).toBe('object');
      const parts = result.llmContent as Part[];
      expect(parts[0]?.text).toContain('Image overview');
      expect(parts[1]?.inlineData).toMatchObject({
        mimeType: 'image/jpeg',
        data: expect.any(String),
        displayName: 'image.png',
      });
      expect(result.returnDisplay).toContain('Read image file');
    });

    it('still strips image for agent reads without the preserve flag', async () => {
      // No preserve flag (default false) — agent tool read / headless path.
      // preserve フラグ無し（既定は false）— エージェントのツール読み込み／ヘッドレス実行の経路。
      const result = await readFakePng(noModalities);
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('does not support image input');
    });

    it('still strips audio when preserveUnsupportedImage is true', async () => {
      const result = await readMedia(
        'clip.mp3',
        'fake audio data',
        'audio/mpeg',
        noModalities,
        { preserveUnsupportedImage: true },
      );
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('does not support audio input');
    });

    it('keeps supported audio bytes unchanged', async () => {
      const audioBytes = 'fake audio data';
      const result = await readMedia(
        'clip.mp3',
        audioBytes,
        'audio/mpeg',
        withModalities({ image: true, audio: true, video: true }),
      );

      expectInline(result, audioBytes, 'audio/mpeg', 'clip.mp3');
    });

    // Regression guards for the /learn local-video path: mime/lite has no
    // .m4v / .mkv entry, so without the detectFileType override map these
    // fell through to the content sampler (misclassified as binary: "Cannot
    // display content of binary file" instead of an inlineData Part) or the
    // binary/size-cap path instead of the media pipeline.
    //
    // 日本語
    // /learn コマンドのローカル動画経路に対する回帰テスト: mime/lite には .m4v / .mkv の項目が無いので、
    // detectFileType の上書き表が無ければ、これらはメディアのパイプラインではなく内容のサンプリング
    // （バイナリと誤分類され、inlineData の Part ではなく "Cannot display content of binary file" になる）や、
    // バイナリ／サイズ上限の経路へ流れてしまっていた。
    it.each([
      [
        'processes an .m4v video as inline data despite the mime/lite gap',
        'tutorial.m4v',
        'fake m4v data',
        'video/x-m4v',
      ],
      [
        'processes an .mkv video as inline data despite the mime/lite gap',
        'movie.mkv',
        'fake mkv data',
        'video/x-matroska',
      ],
    ])('%s', async (_title, name, fakeVideo, mimeType) => {
      const result = await readMedia(name, fakeVideo, null);
      const inline = (
        result.llmContent as { inlineData: { data: string; mimeType: string } }
      ).inlineData;

      expect(typeof result.llmContent).toBe('object');
      expect(inline.data).toBe(Buffer.from(fakeVideo).toString('base64'));
      expect(inline.mimeType).toBe(mimeType);
      expect(result.returnDisplay).toContain('Read video file');
    });

    const PDF_BYTES = Buffer.from('%PDF-1.7');
    const FAKE_PDF = Buffer.from('fake pdf data');
    const LARGE_PDF = Buffer.alloc(2 * MB);
    const REFERENCE = { largePdfBehavior: 'reference' } as const;
    // 【補足】PDF 系テストの共通部品: PDF_BYTES は最小の PDF ヘッダー、LARGE_PDF は「大きな PDF」とみなされる 2MB、
    // REFERENCE は @ 添付時の挙動（大きな PDF をエラーにせず参照扱いにする）を指定するオプション。
    // The tiny FAKE_PDF behind a faked stat size.
    // 小さな FAKE_PDF の stat サイズだけを偽装する（実際に巨大ファイルを書かずにサイズ判定を試すため）。
    const fakePdf = (statSize: number) => ({ data: FAKE_PDF, statSize });
    const fakeStat = (size: number, isFile = true) =>
      vi.spyOn(fs.promises, 'stat').mockResolvedValueOnce({
        size,
        isDirectory: () => false,
        isFile: () => isFile,
      } as fs.Stats);
    type PdfRead = ProcessSingleFileContentOptions & {
      config?: Config;
      data?: Buffer;
      statSize?: number;
    };
    // Writes the test PDF, queues the exec results in call order and reads it
    // (by default as a vision model without native PDF input); `statSize`
    // fakes the stat size for this read only.
    //
    // 日本語
    // テスト用 PDF を書き出し、外部コマンドの実行結果を呼び出し順に積んでから読み込む
    // （既定では「画像には対応するが PDF を直接は受け取れないモデル」として読む）。
    // `statSize` を指定すると、この読み込みの間だけ stat のサイズを偽装する。
    // 【補足】`...execs: ExecResult[]` は可変長引数（Java の ExecResult... と同じ）。例えば
    // readPdf({ data }, pdfinfo(42), PDFTOTEXT) は「1 回目の execFile = pdfinfo が 42 ページと答える、
    // 2 回目 = pdftotext のバージョン確認が成功する」という意味になる。
    async function readPdf(
      {
        config = imageOnly,
        data = PDF_BYTES,
        statSize,
        ...options
      }: PdfRead = {},
      ...execs: ExecResult[]
    ) {
      actualNodeFs.writeFileSync(testPdfFilePath, data);
      mockMimeGetType.mockReturnValue('application/pdf');
      for (const exec of execs) mockExecResult(exec);
      const statSpy = statSize === undefined ? undefined : fakeStat(statSize);
      try {
        return await read(testPdfFilePath, config, options);
      } finally {
        statSpy?.mockRestore();
      }
    }
    const renderPages = (pages: string[], bytesTruncated = false) =>
      mockRender.mockResolvedValue({
        success: true,
        images: pages.map((data) => ({ data, mimeType: 'image/jpeg' })),
        bytesTruncated,
      });
    const expectRendered = (firstPage: number, lastPage: number) =>
      expect(mockRender).toHaveBeenCalledWith(testPdfFilePath, {
        firstPage,
        lastPage,
        signal: undefined,
      });
    const hasText = (parts: MediaPart[], pattern: RegExp) =>
      parts.some((p) => typeof p.text === 'string' && pattern.test(p.text));

    it('should fall back to pdftotext when model does not support PDF', async () => {
      const result = await readPdf({ data: FAKE_PDF });
      expect(typeof result.llmContent).toBe('string');
      // When pdftotext is not installed, should return a helpful error
      // rather than silently skipping
      // pdftotext がインストールされていない場合は、黙ってスキップするのではなく、役に立つエラーを返すべき
      expect(result.llmContent).toContain('Cannot extract text from PDF');
      expect(result.returnDisplay).toContain('Failed to read pdf');
    });

    // 【補足】ページ数の多い PDF の全文をテキスト化するとコンテキストを使い切ってしまうので、
    // 抽出する前に FILE_TOO_LARGE で拒否し、「pages パラメータでページ範囲を指定せよ」と案内する。
    // ページ数は pdfinfo で調べ、pdfinfo が無ければファイルサイズから推定する（2MB → 約 21 ページ）。
    it.each<[string, Buffer, ExecResult, string]>([
      [
        'rejects large full-PDF text fallback before extracting text',
        LARGE_PDF,
        pdfinfo(42),
        "Use the 'pages' parameter",
      ],
      [
        'rejects compact PDFs when pdfinfo reports too many pages',
        Buffer.alloc(64 * 1024),
        pdfinfo(42),
        'has 42 pages',
      ],
      [
        'uses size-heuristic page guidance when pdfinfo is unavailable',
        LARGE_PDF,
        NO_PDFINFO,
        'appears to have about 21 pages',
      ],
    ])('%s', async (_title, data, info, guidance) => {
      const result = await readPdf({ data }, info, PDFTOTEXT);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).toContain(guidance);
      expect(result.returnDisplay).toContain('PDF requires page range');
      expect(mockExecFile).toHaveBeenCalledTimes(2);
      expect(mockExecFile.mock.calls[0]![0]).toBe('pdfinfo');
      expect(mockExecFile.mock.calls[1]![0]).toBe('pdftotext');
    });

    // 【補足】pdftotext が無いならページ範囲を指定しても読めないので、範囲指定の案内より先に
    // 「pdftotext が未インストール」であることを伝える（モデルが無駄な再試行をしないように）。
    it('surfaces missing pdftotext before page-range guidance', async () => {
      const result = await readPdf({ data: LARGE_PDF }, pdfinfo(42));

      expect(result.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
      expect(result.llmContent).toContain('pdftotext is not installed');
      expect(result.llmContent).not.toContain("Use the 'pages' parameter");
      expect(result.returnDisplay).toContain('Failed to read pdf');
      expect(result.stats).toBeDefined();
    });

    // 【補足】ユーザーが @ で添付した大きな PDF はツール呼び出しの失敗にせず、「参照」として案内だけを
    // モデルに渡す（モデルが後で read_file の pages 指定で必要なページを読める）。
    it('returns a reference instead of an error for large @-attached PDFs', async () => {
      const result = await readPdf(
        { ...REFERENCE, data: LARGE_PDF },
        pdfinfo(42),
        PDFTOTEXT,
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain("Use the 'pages' parameter");
      expect(result.returnDisplay).toContain('Referenced large PDF');
      expect(result.stats).toBeDefined();
    });

    it('returns a reference for large @-attached PDFs when pdftotext is unavailable', async () => {
      const result = await readPdf(
        { ...REFERENCE, data: LARGE_PDF },
        pdfinfo(42),
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain("Use the 'pages' parameter");
      expect(result.returnDisplay).toContain('Referenced large PDF');
      expect(result.stats).toBeDefined();
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(mockExecFile.mock.calls[0]![0]).toBe('pdfinfo');
    });

    // 【補足】pages を明示すれば大きな PDF でも拒否されず、そのページだけを pdftotext で抽出する。
    it('keeps explicit pages reads on the pdftotext path', async () => {
      const result = await readPdf(
        { pages: '1', data: LARGE_PDF },
        PDFTOTEXT,
        execOk('page one text'),
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toBe('page one text');
      expect(
        mockExecFile.mock.calls.some((call) => call[0] === 'pdftotext'),
      ).toBe(true);
    });

    // 【補足】pages パラメータの検証: 不正な書式・終端の無い範囲（'1-'）・最大 20 ページ超の範囲は、
    // 外部コマンドを起動する前に INVALID_TOOL_PARAMS で拒否する（モデルが引数を直して再試行できるように）。
    it.each([
      ['abc', 'Invalid pages parameter'],
      ['1-', 'Open-ended page ranges'],
      ['1-21', 'Pages range exceeds maximum of 20'],
    ])(
      'rejects unsafe internal pages value %s before extracting text',
      async (pages, expectedMessage) => {
        const result = await readPdf({ pages });

        expect(result.errorType).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
        expect(result.llmContent).toContain(expectedMessage);
        expect(mockExecFile).not.toHaveBeenCalled();
      },
    );

    // 【補足】以下は「抽出したテキストが大きすぎる」場合のテスト群。DENSE（8 万文字）や CJK 1.1 万文字のように
    // ページ数は少なくても文字量が多い PDF は、そのまま返すとコンテキストを圧迫するので短いエラー（1000 文字未満）
    // で拒否する。@ 添付（REFERENCE）でページ指定が無い場合だけは、エラーにせず参照扱いの案内にする。
    it('rejects overly dense page-range extraction with a short error', async () => {
      const result = await readPdf({ pages: '1' }, PDFTOTEXT, DENSE);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(String(result.llmContent).length).toBeLessThan(1000);
      expect(result.llmContent).toContain('too large to return safely');
      expect(result.llmContent).toContain('selected page exceeds');
    });

    it('rejects dense non-ASCII PDF extraction with a short error', async () => {
      const cjk = execOk('一'.repeat(11_000));
      const result = await readPdf({ pages: '1' }, PDFTOTEXT, cjk);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(String(result.llmContent).length).toBeLessThan(1000);
      expect(result.llmContent).toContain('too large to return safely');
    });

    it('rejects dense no-pages PDF extraction after exact page count allows full reads', async () => {
      const result = await readPdf({}, pdfinfo(2), PDFTOTEXT, DENSE);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.returnDisplay).toContain('PDF text too large');
      expect(String(result.llmContent).length).toBeLessThan(1000);
      expect(
        mockExecFile.mock.calls.some((call) => call[0] === 'pdfinfo'),
      ).toBe(true);
    });

    it('references dense no-pages PDFs for @ attachments', async () => {
      const result = await readPdf(REFERENCE, pdfinfo(2), PDFTOTEXT, DENSE);

      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toContain('Referenced large PDF');
      expect(result.llmContent).toContain('too large to return safely');
    });

    it('rejects dense page-range PDF extraction for @ attachments', async () => {
      const options = { ...REFERENCE, pages: '1-5' };
      const result = await readPdf(options, PDFTOTEXT, DENSE);

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.returnDisplay).toContain('PDF text too large');
      expect(String(result.llmContent).length).toBeLessThan(1000);
      expect(result.stats).toBeDefined();
    });

    // 【補足】ファイルサイズ上限の境界テスト（stat サイズを偽装）: 全文抽出は 100MB ちょうどまで許可し、
    // ページ指定なしで 200MB の PDF は外部コマンドを起動する前に拒否する。
    it('allows full PDF text extraction at the full-text size cap', async () => {
      const result = await readPdf(
        { statSize: 100 * MB },
        pdfinfo(2),
        PDFTOTEXT,
        execOk('full text at cap'),
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toBe('full text at cap');
      expect(mockExecFile).toHaveBeenCalledTimes(3);
    });

    it('rejects huge no-pages PDFs before returning page guidance', async () => {
      const result = await readPdf({ ...REFERENCE, statSize: 200 * MB });

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.returnDisplay).toContain('PDF file too large');
      expect(result.llmContent).toContain("Use the 'pages' parameter");
      expect(result.llmContent).toContain('split the document');
      expect(result.stats).toBeDefined();
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should skip the 10MB size gate when extracting PDF text by pages', async () => {
      // The faked >10MB stat would trip the upstream size gate if it still ran;
      // pdftotext streams oversized PDFs and its output is capped downstream.
      //
      // 日本語
      // 偽装した 10MB 超の stat は、上流のサイズ判定がまだ動いていれば引っかかってしまう。
      // pdftotext は大きな PDF もストリーム処理でき、その出力は後段で上限が掛けられるので、ここでは不要。
      const result = await readPdf({ ...fakePdf(15 * MB), pages: '1-5' });

      // Must not be rejected by the generic 10MB gate.
      // 汎用の 10MB 判定で拒否されてはならない。
      expect(result.error ?? '').not.toContain('10MB limit');
      expect(result.llmContent).not.toMatch(/exceeds the 10MB limit/i);
      // Routed into the pdftotext path — either success or the
      // install-guidance error, never "File size exceeds the 10MB limit".
      // pdftotext の経路に回される — 結果は成功か「インストールせよ」という案内のエラーのどちらかで、
      // 「File size exceeds the 10MB limit」には決してならない。
      expect(result.returnDisplay ?? '').toMatch(/pdf/i);
    });

    // 【補足】ページ指定の抽出はストリーム処理なので上限が大きく、512MB までは許可・600MB は拒否する。
    it('allows explicit page ranges at the paged text-extraction size cap', async () => {
      const result = await readPdf(
        { ...fakePdf(512 * MB), pages: '1-5' },
        PDFTOTEXT,
        execOk('paged text at cap'),
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toBe('paged text at cap');
      expect(mockExecFile).toHaveBeenCalledTimes(2);
    });

    it('rejects explicit page ranges above the paged text-extraction size cap', async () => {
      const result = await readPdf({ ...fakePdf(600 * MB), pages: '1-5' });

      expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).toContain('page-range text extraction');
      expect(result.stats).toBeDefined();
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should still reject oversized PDFs when routing to the native base64 path', async () => {
      // When the model supports PDF modality and no pages arg is provided,
      // the base64 path applies and the 10MB inline-data cap still matters.
      //
      // 日本語
      // モデルが PDF のモダリティに対応していて pages 引数が無い場合は、base64 の経路（PDF をそのまま
      // inlineData で渡す）になるので、10MB の inline データ上限は引き続き有効である。
      const result = await readPdf({ ...fakePdf(15 * MB), config: nativePdf });

      expect(result.error).toContain('10MB limit');
    });

    it('should accept PDF files when model supports PDF', async () => {
      const result = await readPdf({ config: nativePdf, data: FAKE_PDF });
      expect(result.llmContent).toHaveProperty('inlineData');
      expect(
        (result.llmContent as { inlineData: { mimeType: string } }).inlineData
          .mimeType,
      ).toBe('application/pdf');
      expect(result.returnDisplay).toContain('Read pdf file');
    });

    // 【補足】画像対応モデル（imageOnly）向けのフォールバック: テキストが多すぎる、またはスキャン PDF で
    // テキストが取れない（BLANK）場合、PDF のページを JPEG 画像に描画（renderPDFPagesToImages）して渡す。
    // 1 回の読み込みで描画するのは最大 PDF_MAX_PAGES_PER_READ（20）ページまで。ページを黙って落とさず、
    // 省略があれば必ずテキストで注記する。レンダラが使えなければテキストの案内（FILE_TOO_LARGE）に戻る。
    describe('PDF image rendering (vision fallback)', () => {
      it('renders the requested page range when text overflows', async () => {
        renderPages(['AAA', 'BBB']);

        const result = await readPdf({ pages: '1-2' }, PDFTOTEXT, DENSE);

        expect(result.error).toBeUndefined();
        expect(Array.isArray(result.llmContent)).toBe(true);
        const parts = result.llmContent as MediaPart[];
        expect(parts).toHaveLength(2);
        expect(parts[0]!.inlineData).toMatchObject({
          data: 'AAA',
          mimeType: 'image/jpeg',
        });
        expect(result.returnDisplay).toContain('image');
        expectRendered(1, 2);
      });

      it('renders the whole document (up to the ceiling) for a no-pages overflow', async () => {
        renderPages(['P1', 'P2', 'P3']);

        const result = await readPdf({}, pdfinfo(3), PDFTOTEXT, DENSE);

        expect(Array.isArray(result.llmContent)).toBe(true);
        expect(result.llmContent).toHaveLength(3);
        expectRendered(1, PDF_MAX_PAGES_PER_READ);
      });

      it('renders images when extraction fails on a scanned PDF', async () => {
        renderPages(['S1', 'S2']);

        const result = await readPdf({}, pdfinfo(2), PDFTOTEXT, BLANK);

        expect(Array.isArray(result.llmContent)).toBe(true);
        expect(result.llmContent).toHaveLength(2);
      });

      it('still returns page guidance (no render) beyond the page ceiling', async () => {
        const result = await readPdf({}, pdfinfo(42), PDFTOTEXT);

        expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(result.llmContent).toContain("Use the 'pages' parameter");
        expect(mockRender).not.toHaveBeenCalled();
      });

      it('flags truncation (never drops pages silently)', async () => {
        renderPages(['ONLY'], true);

        const result = await readPdf({ pages: '1-5' }, PDFTOTEXT, DENSE);

        expect(hasText(result.llmContent as MediaPart[], /omitted/)).toBe(true);
      });

      it('notes the page ceiling when a no-pages render fills it (page count unknown)', async () => {
        // pdfinfo unavailable -> page count falls back to the size heuristic,
        // which underestimates; the render then fills the 20-page ceiling.
        //
        // 日本語
        // pdfinfo が使えない → ページ数はサイズからの推定に頼ることになり、これは少なめに見積もる。
        // その後の描画で 20 ページの上限いっぱいまで埋まる（＝まだ続きがあるかもしれないと注記すべき）。
        renderPages(
          Array.from({ length: PDF_MAX_PAGES_PER_READ }, (_, i) => `P${i + 1}`),
        );

        const result = await readPdf({}, NO_PDFINFO, PDFTOTEXT, DENSE);

        const parts = result.llmContent as MediaPart[];
        expect(parts.filter((p) => p.inlineData).length).toBe(
          PDF_MAX_PAGES_PER_READ,
        );
        expect(hasText(parts, /per-read maximum/)).toBe(true);
      });

      it('falls back to text guidance when the renderer is unavailable', async () => {
        // mockRender default = failure (renderer unavailable).
        // mockRender の既定 = 失敗（レンダラが使えない）。
        const result = await readPdf({ pages: '1' }, PDFTOTEXT, DENSE);

        expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(result.llmContent).toContain('too large to return safely');
      });

      it('falls back to text guidance when rendering returns no page images', async () => {
        renderPages([]);

        const result = await readPdf({ pages: '1' }, PDFTOTEXT, DENSE);

        expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(result.llmContent).toContain('too large to return safely');
        expect(Array.isArray(result.llmContent)).toBe(false);
        expectRendered(1, 1);
      });
    });

    // 【補足】テキスト専用モデル（noModalities）向けの vision ブリッジ経路のテスト。主モデルは画像を見られないので、
    // ページ画像を描画して別の画像対応モデルに文字起こしさせる。2 つの入口がある:
    // - readAt: @ 添付（preserveUnsupportedImage=true + REFERENCE）。画像を llmContent に直接入れる。
    // - bridge / readBridge: read_file でページ範囲を指定（preparePdfForVisionBridge=true）。描画結果を
    //   pdfVisionBridgeCandidate（描画範囲・残りのページ continuation・失敗時に戻す fallback）として返し、
    //   呼び出し側（read_file）が文字起こしに差し替える。
    // continuation.certainty は、残りページが確実にある（'known'）か、ページ数不明で「あるかもしれない」
    // （'possible'）かを表す。存在しないページを「残りがある」と捏造しないことが重要。
    describe('PDF vision-bridge rendering (text-only model)', () => {
      // An @-attachment read, and an explicit-range read preparing a bridge
      // candidate, both on a text-only model.
      // @ 添付の読み込みと、ブリッジ候補を準備する明示的な範囲指定の読み込み。どちらもテキスト専用モデル上で行う。
      const readAt = (...execs: ExecResult[]) =>
        readPdf(
          {
            config: noModalities,
            preserveUnsupportedImage: true,
            ...REFERENCE,
          },
          ...execs,
        );
      const readBridge = (
        pages: string,
        config: Config,
        ...execs: ExecResult[]
      ) =>
        readPdf({ config, pages, preparePdfForVisionBridge: true }, ...execs);
      const bridge = (pages: string, ...execs: ExecResult[]) =>
        readBridge(pages, noModalities, ...execs);

      it('renders up to VISION_BRIDGE_MAX_IMAGES pages for a scanned @ PDF', async () => {
        renderPages(['B1', 'B2']);

        const result = await readAt(pdfinfo(2), PDFTOTEXT, BLANK, pdfinfo(2));

        expect(Array.isArray(result.llmContent)).toBe(true);
        expectRendered(1, 2);
        const parts = result.llmContent as MediaPart[];
        expect(parts.filter((p) => p.inlineData).length).toBe(2);
        expect(result.pdfVisionBridgeCandidate).toBeUndefined();
      });

      it('notes how many pages were rendered when more remain', async () => {
        renderPages(['1', '2', '3', '4']);

        const result = await readAt(pdfinfo(10), PDFTOTEXT, BLANK, pdfinfo(10));

        const parts = result.llmContent as MediaPart[];
        expect(parts.filter((p) => p.inlineData).length).toBe(4);
        expect(hasText(parts, /pages 5-10 were not included/)).toBe(true);
      });

      it('notes truncation when the render fills the cap and the page count is unknown', async () => {
        renderPages(
          Array.from(
            { length: VISION_BRIDGE_MAX_IMAGES },
            (_, i) => `B${i + 1}`,
          ),
        );

        // pdfinfo unavailable on both the pre-gate probe and the note probe.
        // 事前判定時の確認と、注記作成時の確認の両方で pdfinfo が使えない状態にする。
        const result = await readAt(NO_PDFINFO, PDFTOTEXT, BLANK, NO_PDFINFO);

        const parts = result.llmContent as MediaPart[];
        expect(parts.filter((p) => p.inlineData).length).toBe(
          VISION_BRIDGE_MAX_IMAGES,
        );
        // No exact count is known, so no "of N", but truncation is still noted.
        // 正確なページ数が分からないので「of N」は書かないが、打ち切りがあったことは注記する。
        const note = parts.find(
          (p) =>
            typeof p.text === 'string' && /later pages may remain/.test(p.text),
        );
        expect(note).toBeDefined();
        expect(note!.text).not.toMatch(/pages \d+-\d+ were not included/);
      });

      it('renders from the requested start page and records the remaining range', async () => {
        renderPages(['20', '21', '22', '23']);

        const result = await bridge('20-25', PDFTOTEXT, BLANK, pdfinfo(25));

        expectRendered(20, 23);
        const parts = result.llmContent as Part[];
        expect(
          parts
            .filter((part) => part.inlineData)
            .map((part) => part.inlineData?.displayName),
        ).toEqual([
          'document.pdf (page 20)',
          'document.pdf (page 21)',
          'document.pdf (page 22)',
          'document.pdf (page 23)',
        ]);
        expect(result.pdfVisionBridgeCandidate).toMatchObject({
          reason: 'text_extraction_failed',
          renderedRange: { firstPage: 20, lastPage: 23 },
          continuation: { certainty: 'known', firstPage: 24, lastPage: 25 },
        });
      });

      it('clips an explicit range to the actual PDF and does not invent remaining pages', async () => {
        renderPages(['4', '5', '6']);

        const result = await bridge('4-8', PDFTOTEXT, BLANK, pdfinfo(6));

        expectRendered(4, 6);
        expect(result.pdfVisionBridgeCandidate).toMatchObject({
          renderedRange: { firstPage: 4, lastPage: 6 },
        });
        expect(result.pdfVisionBridgeCandidate?.continuation).toBeUndefined();
        expect(JSON.stringify(result.llmContent)).not.toContain('pages 7-8');
      });

      // 【補足】ページ数不明でも、要求より少ない枚数しか描画されなければ「PDF の終端に達した」とみなし、
      // 残りページは無いと判断する（7-8 ページが残っているとは書かない）。
      it('treats a short render as EOF when the PDF page count is unavailable', async () => {
        renderPages(['4', '5', '6']);

        const result = await bridge('4-8', PDFTOTEXT, BLANK, NO_PDFINFO);

        expectRendered(4, 7);
        expect(result.pdfVisionBridgeCandidate?.continuation).toBeUndefined();
        expect(JSON.stringify(result.llmContent)).not.toContain('pages 7-8');
      });

      it('marks continuation as possible when an unknown PDF fills the render cap', async () => {
        renderPages(['20', '21', '22', '23']);

        const result = await bridge('20-25', PDFTOTEXT, BLANK, NO_PDFINFO);

        expect(result.pdfVisionBridgeCandidate?.continuation).toEqual({
          certainty: 'possible',
          firstPage: 24,
          requestedLastPage: 25,
        });
        expect(JSON.stringify(result.llmContent)).toContain(
          'additional requested pages may exist from page 24 through page 25',
        );
      });

      it('does not render when an explicit range starts past the PDF end', async () => {
        const result = await bridge('20-25', PDFTOTEXT, BLANK, pdfinfo(6));

        expect(mockRender).not.toHaveBeenCalled();
        expect(result.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.pdfVisionBridgeCandidate).toBeUndefined();
      });

      it('prepares a candidate when an explicit single page still overflows', async () => {
        renderPages(['20']);

        const result = await bridge('20', PDFTOTEXT, DENSE, pdfinfo(25));

        expectRendered(20, 20);
        expect(result.pdfVisionBridgeCandidate).toMatchObject({
          reason: 'single_page_text_overflow',
          renderedRange: { firstPage: 20, lastPage: 20 },
          fallback: { errorType: ToolErrorType.FILE_TOO_LARGE },
        });
      });

      it('renders an actual one-page @ PDF when its text overflows', async () => {
        renderPages(['1']);

        const result = await readAt(pdfinfo(1), PDFTOTEXT, DENSE);

        expect(result.error).toBeUndefined();
        expect(
          (result.llmContent as MediaPart[]).filter((part) => part.inlineData),
        ).toHaveLength(1);
        expect(result.pdfVisionBridgeCandidate).toBeUndefined();
      });

      // 【補足】画像の合計バイト数の予算で描画が打ち切られた（bytesTruncated=true）場合も、
      // 描画できなかったページ（22-25）を continuation に記録し、本文にも注記する。
      it('records unrendered requested pages when the byte budget truncates images', async () => {
        renderPages(['20', '21'], true);

        const result = await bridge('20-25', PDFTOTEXT, BLANK, pdfinfo(25));

        expect(result.pdfVisionBridgeCandidate).toMatchObject({
          renderedRange: { firstPage: 20, lastPage: 21 },
          continuation: { certainty: 'known', firstPage: 22, lastPage: 25 },
        });
        expect(JSON.stringify(result.llmContent)).toContain(
          'pages 22-25 were not included',
        );
      });

      // 【補足】ブリッジは「1 ページでも溢れる」「テキストが取れない」場合の救済。複数ページのテキストが
      // 溢れるならページ範囲を狭めればよく、PDF をそのまま読めるモデルならブリッジ自体が不要なので描画しない。
      it.each([
        [
          'does not render when a multi-page text result overflows',
          '20-25',
          noModalities,
        ],
        [
          'does not bridge explicit page overflow for a native PDF model',
          '20',
          withModalities({ pdf: true }),
        ],
      ])('%s', async (_title, pages, config) => {
        const result = await readBridge(pages, config, PDFTOTEXT, DENSE);

        expect(result.errorType).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(result.pdfVisionBridgeCandidate).toBeUndefined();
        expect(mockRender).not.toHaveBeenCalled();
      });

      // 【補足】描画に失敗した／1 枚も得られなかった場合は、元のテキスト抽出失敗のエラーに戻し、候補は返さない。
      it.each([
        [
          'restores the extraction failure when bridge rendering fails',
          () =>
            mockRender.mockResolvedValue({
              success: false,
              error: 'renderer unavailable',
            }),
        ],
        [
          'restores the extraction failure when rendering returns no page images',
          () => renderPages([]),
        ],
      ])('%s', async (_title, setupRender) => {
        setupRender();

        const result = await bridge('20-25', PDFTOTEXT, BLANK, pdfinfo(25));

        expect(result.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.llmContent).toContain('Cannot extract text from PDF');
        expect(result.pdfVisionBridgeCandidate).toBeUndefined();
      });

      it('keeps text-heavy @ PDFs as reference (text-first, no render)', async () => {
        const result = await readAt(pdfinfo(2), PDFTOTEXT, DENSE);

        expect(result.error).toBeUndefined();
        expect(result.returnDisplay).toContain('Referenced large PDF');
        expect(result.llmContent).toContain('too large to return safely');
        expect(mockRender).not.toHaveBeenCalled();
      });

      it('does not render without the bridge flag (scanned stays an error)', async () => {
        const options = { config: noModalities };
        const result = await readPdf(options, pdfinfo(2), PDFTOTEXT, BLANK);

        expect(result.errorType).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.llmContent).toContain('Cannot extract text from PDF');
        expect(mockRender).not.toHaveBeenCalled();
      });

      // 【補足】preparePdfForVisionBridge は PDF 専用のフラグであり、通常の画像ファイルの扱い（未対応の案内文）は変えない。
      it('does not preserve ordinary images with the PDF-only bridge flag', async () => {
        const result = await readFakePng(noModalities, {
          preparePdfForVisionBridge: true,
        });

        expect(result.llmContent).toContain('Unsupported image file');
        expect(Array.isArray(result.llmContent)).toBe(false);
      });
    });

    // 【補足】SVG は XML テキストなので、画像としてではなくテキストとしてそのまま読む（1MB 未満の場合）。
    it('should read an SVG file as text when under 1MB', async () => {
      const svgContent = `
    <svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
      <rect width="100" height="100" fill="blue" />
    </svg>
  `;
      const result = await readMedia('test.svg', svgContent, 'image/svg+xml');

      expect(result.llmContent).toBe(svgContent);
      expect(result.returnDisplay).toContain('Read SVG as text');
    });

    it('should skip binary files', async () => {
      actualNodeFs.writeFileSync(
        testBinaryFilePath,
        Buffer.from([0x00, 0x01, 0x02]),
      );
      mockMimeGetType.mockReturnValueOnce('application/octet-stream');
      // isBinaryFile will operate on the real file.
      // isBinaryFile は（モックではなく）実ファイルに対して判定を行う。

      const result = await read(testBinaryFilePath);
      expect(result.llmContent).toContain(
        'Cannot display content of binary file',
      );
      expect(result.returnDisplay).toContain('Skipped binary file: app.exe');
    });

    it('should read text-looking .dat files as text', async () => {
      const content = '<?php echo "ok";\n';
      const filePath = writeTemp('legacy-controller.dat', content);
      mockMimeGetType.mockReturnValueOnce(null);

      const result = await read(filePath);

      expect(result.llmContent).toBe(content);
      expect(result.returnDisplay).toBe('');
      expect(result.error).toBeUndefined();
    });

    it('should handle path being a directory', async () => {
      const result = await read(directoryPath);
      expect(result.error).toContain('Path is a directory');
      expect(result.returnDisplay).toContain('Path is a directory');
    });

    // 【補足】以下はテキストの行範囲読み（offset/limit）・切り詰めのテスト群。fsRead はファイルシステムサービスの
    // readTextFile を直接呼ぶヘルパー、numberedLines は 'Line 1'〜'Line N' の配列を作るヘルパー。
    const fsRead = (
      content: string,
      request: { line?: number; maxOutputBytes?: number } = {},
    ) => {
      actualNodeFs.writeFileSync(testTextFilePath, content);
      return fsService.readTextFile({ path: testTextFilePath, ...request });
    };
    const numberedLines = (count: number) =>
      Array.from({ length: count }, (_, i) => `Line ${i + 1}`);

    it('should paginate text files correctly (offset and limit)', async () => {
      const lines = numberedLines(20);
      const result = await readText(lines.join('\n'), mockConfig, {
        offset: 5,
        limit: 5,
      }); // Read lines 6-10 （6〜10 行目を読む。offset は 0 始まりなので 5 は 6 行目）

      expect(result.llmContent).toBe(lines.slice(5, 10).join('\n'));
      expect(result.returnDisplay).toBe('Read lines 6-10 of 20 from test.txt');
      expect(result.isTruncated).toBe(true);
      expect(result.originalLineCount).toBe(20);
      expect(result.linesShown).toEqual([6, 10]);
    });

    // 【補足】processSingleFileContent(path, config, offset, limit) という旧来の位置引数形式の呼び出しも、
    // オーバーロード（TypeScript の関数オーバーロード宣言）で引き続きサポートしていることを確認する。
    it('should preserve legacy positional pagination arguments', async () => {
      const lines = numberedLines(20);
      actualNodeFs.writeFileSync(testTextFilePath, lines.join('\n'));

      const result = await processSingleFileContent(
        testTextFilePath,
        mockConfig,
        5,
        5,
      );

      expect(result.llmContent).toBe(lines.slice(5, 10).join('\n'));
      expect(result.returnDisplay).toBe('Read lines 6-10 of 20 from test.txt');
      expect(result.linesShown).toEqual([6, 10]);
    });

    it('should identify truncation when reading the end of a file', async () => {
      const lines = numberedLines(20);
      // Read from line 11 to 20. The start is not 0, so it's truncated.
      // 11〜20 行目を読む。開始位置が 0 ではないので「切り詰めあり（一部だけ読んだ）」扱いになる。
      const result = await readText(lines.join('\n'), mockConfig, {
        offset: 10,
        limit: 10,
      });

      expect(result.llmContent).toContain(lines.slice(10, 20).join('\n'));
      expect(result.returnDisplay).toBe('Read lines 11-20 of 20 from test.txt');
      expect(result.isTruncated).toBe(true); // This is the key check for the bug （これがバグ再発を防ぐ肝心の確認）
      expect(result.originalLineCount).toBe(20);
      expect(result.linesShown).toEqual([11, 20]);
    });

    it('should handle limit exceeding file length', async () => {
      const content = ['Line 1', 'Line 2'].join('\n');
      const result = await readText(content, mockConfig, {
        offset: 0,
        limit: 10,
      });

      expect(result.llmContent).toBe(content);
      expect(result.returnDisplay).toBe('');
      expect(result.isTruncated).toBe(false);
      expect(result.originalLineCount).toBe(2);
      expect(result.linesShown).toEqual([1, 2]);
    });

    // 【補足】以下はファイルシステムサービス（StandardFileSystemService.readTextFile）と
    // readFileWithLineAndLimit の、大きなファイルに対する読み込み方式のテスト。_meta には
    // 元の行数（originalLineCount）、それが正確か（Exact）、バイト数上限で切られたか（truncatedByBytes）が入る。
    // 行番号指定（line）付きの大きなファイルはストリームで読むため、総行数は正確に数えない（Exact=false）。
    it('should preserve default full file-system reads for large text files', async () => {
      const content = `head\n${'x'.repeat(11 * MB)}`;
      const result = await fsRead(content);

      expect(result.content).toBe(content);
      expect(result._meta?.originalLineCount).toBe(2);
      expect(result._meta?.originalLineCountExact).toBe(true);
      expect(result._meta?.truncatedByBytes).not.toBe(true);
    });

    it('should stream explicit offset reads for large text files', async () => {
      const content = `skip\n${'line\n'.repeat(3 * MB)}`;
      const result = await fsRead(content, { line: 1 });

      expect(result.content.startsWith('line\n')).toBe(true);
      expect(result.content.startsWith('skip\n')).toBe(false);
      expect(result._meta?.originalLineCountExact).toBe(false);
      expect(result._meta?.truncatedByBytes).toBe(true);
    });

    it('should preserve unbounded explicit line-zero reads below the large-file threshold', async () => {
      const content = `head\n${'body\n'.repeat(6_000)}tail\n`;
      const result = await fsRead(content, { line: 0 });

      expect(result.content).toBe(content);
      expect(result._meta?.truncatedByBytes).not.toBe(true);
    });

    it('should enforce maxOutputBytes for default file-system reads below the large-file threshold', async () => {
      const result = await fsRead('x'.repeat(100), { maxOutputBytes: 10 });

      expect(result.content).toBe('x'.repeat(10));
      expect(result._meta?.originalLineCount).toBe(1);
      expect(result._meta?.originalLineCountExact).toBe(true);
      expect(result._meta?.truncatedByBytes).toBe(true);
    });

    // 【補足】11MB を超える GBK（非 UTF-8）のファイルは、ストリーム読み込みで文字コードを安全に扱えないため
    // LargeNonUtf8TextError を投げる。途中で握りつぶさず呼び出し元まで伝わることを確認する。
    it('should propagate large non-UTF-8 errors through bounded reads', async () => {
      const gbkLine = iconvEncode('中文日志行\n', 'gbk');
      const gbkChunk = Buffer.concat(
        Array.from({ length: 1024 }, () => gbkLine),
      );
      const repeatCount = Math.ceil((11 * MB) / gbkChunk.length);
      actualNodeFs.writeFileSync(
        testTextFilePath,
        Buffer.concat(Array.from({ length: repeatCount }, () => gbkChunk)),
      );

      await expect(
        readFileWithLineAndLimit({
          path: testTextFilePath,
          limit: 10,
          maxOutputBytes: 10_000,
        }),
      ).rejects.toThrow(LargeNonUtf8TextError);
    });

    it.each([
      ['should propagate aborts from unbounded full reads', 'hello\nworld'],
      [
        'should propagate aborts before large unbounded full reads',
        'x'.repeat(11 * MB),
      ],
    ])('%s', async (_title, content) => {
      // 【補足】既に中断済みの AbortSignal を渡すと、小さなファイルでも大きなファイルでも
      // 読み込みを始めずに abort エラーで reject されること（ユーザーの Esc キャンセルなどを尊重する）。
      actualNodeFs.writeFileSync(testTextFilePath, content);
      const controller = new AbortController();
      controller.abort();

      await expect(
        readFileWithLineAndLimit({
          path: testTextFilePath,
          limit: Number.POSITIVE_INFINITY,
          signal: controller.signal,
        }),
      ).rejects.toThrow(/abort/i);
    });

    // 【補足】改行コード（CRLF/LF）の判定結果が、全体読み込みと範囲読み込みで一致すること。
    // 編集ツールは改行コードを保持して書き戻すので、経路によって判定が食い違うと改行が変わってしまう。
    it('reports lineEnding and truncatedByBytes on an unbounded read', async () => {
      actualNodeFs.writeFileSync(
        testTextFilePath,
        'alpha\r\nbravo\r\ncharlie\r\n',
      );

      const whole = await readFileWithLineAndLimit({
        path: testTextFilePath,
        limit: Number.POSITIVE_INFINITY,
      });
      const range = await readFileWithLineAndLimit({
        path: testTextFilePath,
        limit: 3,
      });

      expect(whole.lineEnding).toBe('crlf');
      expect(whole.truncatedByBytes).toBe(false);
      expect(whole.lineEnding).toBe(range.lineEnding);
      expect(whole.truncatedByBytes).toBe(range.truncatedByBytes);
    });

    // 【補足】呼び出し側が stat 済みの情報（stats）を渡した場合は再度 stat しないこと（無駄な I/O の削減と、
    // 読み込み中にファイルが差し替わった場合の不整合防止）。stat が呼ばれたら失敗するようにして検証する。
    it('should use provided stats when reading with line and byte limits', async () => {
      actualNodeFs.writeFileSync(testTextFilePath, 'hello\nworld');
      const stats = actualNodeFs.statSync(testTextFilePath);
      const statSpy = vi
        .spyOn(fs.promises, 'stat')
        .mockRejectedValueOnce(new Error('unexpected stat'));

      try {
        const result = await readFileWithLineAndLimit({
          path: testTextFilePath,
          limit: 1,
          maxOutputBytes: 100,
          stats,
        });

        expect(result.content).toBe('hello');
        expect(statSpy).not.toHaveBeenCalled();
      } finally {
        statSpy.mockRestore();
      }
    });

    // 【補足】切り詰めしきい値（2500）は「文字数」なので、1 文字 3 バイトの '你' × 1000（3000 バイト）は切り詰めない。
    it('should not byte-truncate multibyte text before the character limit', async () => {
      const content = '你'.repeat(1000);
      const result = await readText(content);

      expect(result.llmContent).toBe(content);
      expect(result.returnDisplay).toBe('');
      expect(result.isTruncated).toBe(false);
    });

    // 【補足】1 行が長すぎる場合は 2000 文字で切って '... [truncated]' を付け、さらに全体の文字数しきい値
    // （mockConfig の 2500）に達した時点で以降の行は読まない。returnDisplay にも (truncated) が付く。
    it('should truncate long lines in text files', async () => {
      const longLine = 'a'.repeat(2500);
      const result = await readText(
        `Short line\n${longLine}\nAnother short line`,
      );

      expect(result.llmContent).toContain('Short line');
      expect(result.llmContent).toContain(
        longLine.substring(0, 2000) + '... [truncated]',
      );
      expect(result.llmContent).not.toContain('Another short line');
      expect(result.returnDisplay).toBe(
        'Read lines 1-2 of 3 from test.txt (truncated)',
      );
      expect(result.isTruncated).toBe(true);
    });

    it.each<[string, string[], number, string]>([
      [
        'should truncate when line count exceeds the limit',
        numberedLines(11), // Read 5 lines, but there are 11 total （全 11 行のうち 5 行だけ読む）
        5,
        'Read lines 1-5 of 11 from test.txt',
      ],
      [
        'should truncate when a line length exceeds the character limit',
        [...numberedLines(10), 'b'.repeat(2500)], // Read all 11, including the long one （長い行も含めて 11 行すべて読む）
        11,
        'Read lines 1-11 of 11 from test.txt (truncated)',
      ],
      [
        'should truncate both line count and line length when both exceed limits',
        // Read 10 lines out of 20, including the long 5th line
        // 20 行のうち 10 行を読む。5 行目が長い行（そこで文字数しきい値に達し、1-5 行目で打ち切られる）
        numberedLines(20).map((line, i) => (i === 4 ? 'c'.repeat(2500) : line)),
        10,
        'Read lines 1-5 of 20 from test.txt (truncated)',
      ],
    ])('%s', async (_title, lines, limit, display) => {
      const result = await readText(lines.join('\n'), mockConfig, {
        offset: 0,
        limit,
      });

      expect(result.isTruncated).toBe(true);
      expect(result.returnDisplay).toBe(display);
    });

    // 【補足】大きなテキストファイル（約 12MB）も 10MB 上限エラーにはせず、先頭から上限まで読んで切り詰める。
    // 全体を数えないので総行数は「少なくとも N 行」（originalLineCountExact=false）になる。
    it('should read large text files through bounded truncation instead of the 10MB gate', async () => {
      const lines = Array.from(
        { length: 65_000 },
        (_, index) => `Line ${index + 1} ${'x'.repeat(180)}`,
      );
      const result = await readText(lines.join('\n'));

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Line 1');
      expect(result.returnDisplay).toContain('Read lines 1-');
      expect(result.isTruncated).toBe(true);
      expect(result.originalLineCount).toBeGreaterThanOrEqual(
        result.linesShown?.[1] ?? 1,
      );
      expect(result.originalLineCount).toBeLessThan(65_000);
      expect(result.originalLineCountExact).toBe(false);
      expect(result.linesShown?.[0]).toBe(1);
    });

    it('should stream large text files when line truncation is disabled', async () => {
      const result = await readText(
        'x'.repeat(11 * MB),
        withConfig({
          getTruncateToolOutputLines: () => Number.POSITIVE_INFINITY,
        }),
      );

      expect(result.error).toBeUndefined();
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('... [truncated]');
      expect(result.returnDisplay).toBe(
        'Read lines 1-1 of at least 1 from test.txt (truncated)',
      );
      expect(result.isTruncated).toBe(true);
      expect(result.originalLineCountExact).toBe(false);
    });

    // 【補足】文字数による切り詰めは無効でも、ファイルシステムサービスがバイト数上限で切った（truncatedByBytes）
    // 場合は '... [truncated]' を 1 回だけ付け、「少なくとも 1 行」と表示すること。
    it('should mark byte truncation metadata without character truncation', async () => {
      const result = await readText(
        'visible',
        withConfig({
          getTruncateToolOutputThreshold: () => Number.POSITIVE_INFINITY,
          getFileSystemService: () => ({
            readTextFile: vi.fn().mockResolvedValue({
              content: 'visible',
              _meta: {
                originalLineCount: 1,
                originalLineCountExact: false,
                truncatedByBytes: true,
              },
            }),
          }),
        }),
      );

      expect(typeof result.llmContent).toBe('string');
      const llmContent = result.llmContent as string;
      expect(llmContent).toBe('visible\n... [truncated]');
      expect(llmContent.match(/\.\.\. \[truncated\]/g)).toHaveLength(1);
      expect(result.returnDisplay).toBe(
        'Read lines 1-1 of at least 1 from test.txt (truncated)',
      );
      expect(result.isTruncated).toBe(true);
    });

    // 【補足】サービスが _meta を返さない場合でも、読んだ範囲（10〜11 行目）から「少なくとも 11 行ある」と下限を推定する。
    it('should use selected range as a lower bound when large file metadata is missing', async () => {
      const result = await readText(
        'x'.repeat(11 * MB),
        withConfig({
          getFileSystemService: () => ({
            readTextFile: vi
              .fn()
              .mockResolvedValue({ content: 'visible\nnext' }),
          }),
        }),
        { offset: 9, limit: 2 },
      );

      expect(result.originalLineCount).toBe(11);
      expect(result.originalLineCountExact).toBe(false);
      expect(result.returnDisplay).toBe(
        'Read lines 10-11 of at least 11 from test.txt',
      );
    });

    // 【補足】ユーザー設定で出力の切り詰めを無効化（しきい値 = 無限大）している場合は、11MB でも全文を返す。
    it('should preserve disabled output truncation for large text files', async () => {
      const byteLength = 11 * MB;
      const result = await readText(
        'x'.repeat(byteLength),
        withConfig({
          getTruncateToolOutputThreshold: () => Number.POSITIVE_INFINITY,
        }),
      );

      expect(typeof result.llmContent).toBe('string');
      const llmContent = result.llmContent as string;
      expect(llmContent).toHaveLength(byteLength);
      expect(llmContent).not.toContain('... [truncated]');
      expect(result.returnDisplay).toBe('');
      expect(result.isTruncated).toBe(false);
    });

    // 【補足】テキストと違い、inlineData で送るメディアは途中で切れないので、10MB 超は従来どおりエラーにする。
    it('should still return an error if an inline media file exceeds 10MB', async () => {
      const gif = Buffer.alloc(11 * MB);
      const result = await readMedia('large.gif', gif, 'image/gif');

      expect(result.error).toContain('File size exceeds the 10MB limit');
      expect(result.returnDisplay).toContain(
        'File size exceeds the 10MB limit',
      );
      expect(result.llmContent).toContain('File size exceeds the 10MB limit');
    });

    it('should allow explicit page ranges above the full-PDF text-extraction size cap', async () => {
      const result = await readPdf(
        { ...fakePdf(200 * MB), pages: '1-5' },
        PDFTOTEXT,
        execOk('selected page text'),
      );

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toBe('selected page text');
      expect(result.returnDisplay).toContain('Read pdf as text (pages 1-5)');
    });

    it('should reject non-regular files (FIFOs, devices, sockets)', async () => {
      // A FIFO / socket / /dev/zero shows up as a non-file, non-directory
      // stat entry. stats.size is typically 0 or meaningless, so without
      // this guard a caller could accidentally stream /dev/zero through
      // pdftotext until the timeout fires.
      //
      // 日本語
      // FIFO（名前付きパイプ）/ ソケット / /dev/zero は、stat 上「ファイルでもディレクトリでもない」エントリとして現れる。
      // stats.size は通常 0 か意味の無い値なので、このガードが無いと、呼び出し側がうっかり /dev/zero を
      // タイムアウトまで pdftotext に流し込み続けてしまう可能性がある。
      // 【補足】fakeStat(0, false) で isFile() が false を返す stat を 1 回分だけ偽装している。
      const statSpy = fakeStat(0, false);

      try {
        const result = await readText('placeholder');

        expect(result.error).toMatch(/not a regular file/i);
        expect(result.returnDisplay).toMatch(/not a regular file/i);
      } finally {
        statSpy.mockRestore();
      }
    });
  });
});
