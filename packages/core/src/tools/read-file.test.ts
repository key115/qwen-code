/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// read-file.ts の ReadFileTool（LLM がファイルを読むための read_file ツール）を検証するテスト。
// テキスト・画像・PDF・音声・動画・Jupyter ノートブック・SVG などファイル種別ごとの出力形式、
// offset/limit/pages によるページング、メディアのサイズ上限、FileReadCache（読了記録。edit/write 系ツールが
// 「事前に全文を読んだか」を確認するのに使う）との連携、権限・ワークスペース境界、ビジョンブリッジ
// （画像非対応モデル向けに画像を文字説明へ変換する仕組み）などを、一時ディレクトリの実ファイルで確認する。
// PDF の解析・レンダリングとビジョンブリッジは外部コマンド・モデル呼び出しを伴うためモックしている。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ReadFileToolParams } from './read-file.js';
import { ReadFileTool } from './read-file.js';
import { ToolErrorType } from './tool-error.js';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import sharp from 'sharp';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type {
  FileReadRequest,
  FileReadSource,
} from '../utils/file-read-source.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import type { ToolResult } from './tools.js';
import type { VisionBridgeNoticeDisplay } from '../services/visionBridge/vision-bridge-service.js';
import { normalizeParts } from '../services/visionBridge/image-part-utils.js';
import { createHash } from 'node:crypto';

// 【補足】vi.hoisted() で作ったモックは、巻き上げられる vi.mock() のファクトリーから参照できる。
// ビジョンブリッジ（画像→テキスト変換）を実行するか・実行結果をテストごとに制御するためのもの。
const visionBridgeMocks = vi.hoisted(() => ({
  runVisionBridge: vi.fn(),
  shouldRunVisionBridge: vi.fn(),
}));

// 【補足】PDF 処理（pdftotext によるテキスト抽出・ページ数取得・画像へのレンダリング）のモック。
// 実際の外部コマンドに依存せず、成功/失敗を自由に切り替えるため。
const pdfMocks = vi.hoisted(() => ({
  extractPDFText: vi.fn(),
  getPDFPageCount: vi.fn(),
  isPdftotextAvailable: vi.fn(),
  renderPDFPagesToImages: vi.fn(),
}));

// 【補足】テレメトリーのログ出力は無効化する。
vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

// 【補足】本物のモジュールをベースに、runVisionBridge / shouldRunVisionBridge だけを差し替える（部分モック）。
vi.mock(
  '../services/visionBridge/vision-bridge-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../services/visionBridge/vision-bridge-service.js')
      >();
    return {
      ...actual,
      runVisionBridge: visionBridgeMocks.runVisionBridge,
      shouldRunVisionBridge: visionBridgeMocks.shouldRunVisionBridge,
    };
  },
);

vi.mock('../utils/pdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/pdf.js')>();
  return {
    ...actual,
    extractPDFText: pdfMocks.extractPDFText,
    getPDFPageCount: pdfMocks.getPDFPageCount,
    isPdftotextAvailable: pdfMocks.isPdftotextAvailable,
    renderPDFPagesToImages: pdfMocks.renderPDFPagesToImages,
  };
});

// 【補足】よく使う定数: ページング指定なしの状態、全メディア種別（画像・PDF・音声・動画）に対応したモデルの入力モダリティ。
const nullPagination = { offset: null, limit: null, pages: null };
const allModalities = { image: true, pdf: true, audio: true, video: true };

// 【補足】「line 1\nline 2\n…」のような行番号付きテキストを作るヘルパー。Array.from({ length }) で長さ N の配列を作る定番の書き方。
const numberedLines = (count: number, prefix = 'line') =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join('\n');

// 【補足】Jupyter ノートブックのコードセル（出力付き）と、ノートブック全体の JSON 文字列を作るヘルパー。
const codeCell = (source: string, count: number, output: string) => ({
  cell_type: 'code',
  source: [source],
  execution_count: count,
  outputs: [{ output_type: 'stream', text: [output] }],
  metadata: {},
});
const notebookJson = (cells: object[]) =>
  JSON.stringify({ cells, metadata: { language_info: { name: 'python' } } });

describe('ReadFileTool', () => {
  let tempRootDir: string;
  let tool: ReadFileTool;
  let fileReadCache: FileReadCache;
  const abortSignal = new AbortController().signal;

  // 日本語
  // 意図的に getEffectiveInputModalities・getPlansDir・storage.getWorkflowRunsDir を持たせていない。
  // これらが無い Config で作ると、オプショナル呼び出し（`?.()`）のフォールバック経路を通る。
  // スイート本体の Config（beforeEach で作るもの）はこの 3 つをすべて追加する。
  // 【補足】overrides / storage でメソッドを上書き・追加できる。Config は部分的なスタブを `as unknown as Config` で型変換している。
  // Deliberately has no getEffectiveInputModalities, getPlansDir or
  // storage.getWorkflowRunsDir: configs built without them exercise the
  // optional-call fallbacks. The suite's main config adds all three.
  function makeConfig(
    overrides: Record<string, unknown> = {},
    storage: Record<string, unknown> = {},
  ): Config {
    return {
      getFileService: () => new FileDiscoveryService(tempRootDir),
      getFileSystemService: () => new StandardFileSystemService(),
      getTargetDir: () => tempRootDir,
      getModel: () => 'test-model',
      getWorkspaceContext: () => createMockWorkspaceContext(tempRootDir),
      storage: {
        getProjectTempDir: () => path.join(tempRootDir, '.temp'),
        getProjectDir: () => path.join(tempRootDir, '.project'),
        getUserSkillsDirs: () => [path.join(os.homedir(), '.qwen', 'skills')],
        ...storage,
      },
      getTruncateToolOutputThreshold: () => 2500,
      getTruncateToolOutputLines: () => 500,
      getContentGeneratorConfig: () => ({ modalities: { ...allModalities } }),
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: () => false,
      ...overrides,
    } as unknown as Config;
  }

  // 【補足】メディア（画像など）を一切扱えないモデルを表す上書き設定。
  const noMediaModalities = {
    getContentGeneratorConfig: () => ({ modalities: {} }),
  };

  // （訳）相対パスは一時ルートからの相対として解決し、絶対パスはそのまま使う。
  // Relative paths resolve against the temp root; absolute ones pass through.
  const inRoot = (file: string) =>
    path.isAbsolute(file) ? file : path.join(tempRootDir, file);

  // 【補足】ファイルを（必要なら親ディレクトリも作って）書き出し、絶対パスを返すヘルパー。
  async function put(file: string, content: string | Buffer): Promise<string> {
    const filePath = inRoot(file);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, content);
    return filePath;
  }

  // 【補足】画像処理ライブラリ sharp で、指定サイズの単色 PNG を生成するヘルパー。
  async function putPng(file: string, width: number, height: number) {
    const filePath = inRoot(file);
    await sharp({
      create: { width, height, channels: 3, background: '#306090' },
    })
      .png()
      .toFile(filePath);
    return filePath;
  }

  // （訳）Read をビルドして実行までを一度に行う。引数が文字列なら file_path とみなす。
  // Builds + executes a Read in one shot; a bare string is the file_path.
  async function read(
    params: string | ReadFileToolParams,
    toolOverride: ReadFileTool = tool,
    signal: AbortSignal = abortSignal,
  ): Promise<ToolResult> {
    const p = typeof params === 'string' ? { file_path: params } : params;
    return toolOverride.build(p).execute(signal);
  }

  // 【補足】FileReadCache に「最新（fresh）」の読了記録があることを確認し、その記録（entry）を返すヘルパー。
  function cachedEntry(filePath: string) {
    const status = fileReadCache.check(fs.statSync(filePath));
    expect(status.state).toBe('fresh');
    if (status.state !== 'fresh') throw new Error('missing read record');
    return status.entry;
  }

  // 【補足】各テストの前に、モックを既定状態（ビジョンブリッジは実行しない、PDF はテキスト層なし・31 ページ・レンダリング不可）に戻し、
  // 一時ディレクトリと新しい FileReadCache、全モダリティ対応の Config でツールを作り直す。
  beforeEach(async () => {
    visionBridgeMocks.runVisionBridge.mockReset();
    visionBridgeMocks.shouldRunVisionBridge.mockReset().mockReturnValue(false);
    pdfMocks.extractPDFText.mockReset().mockResolvedValue({
      success: false,
      error: 'No extractable text layer.',
    });
    pdfMocks.getPDFPageCount.mockReset().mockResolvedValue(31);
    pdfMocks.isPdftotextAvailable.mockReset().mockResolvedValue(true);
    pdfMocks.renderPDFPagesToImages.mockReset().mockResolvedValue({
      success: false,
      error: 'PDF rendering unavailable.',
    });

    tempRootDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'read-file-tool-root-'),
    );
    fileReadCache = new FileReadCache();
    tool = new ReadFileTool(
      makeConfig(
        {
          getPlansDir: () => path.join(os.homedir(), '.qwen', 'plans'),
          getEffectiveInputModalities: () => ({ ...allModalities }),
        },
        {
          getWorkflowRunsDir: () => path.join(tempRootDir, '.workflow-runs'),
        },
      ),
    );
  });

  // 【補足】vi.stubEnv で差し替えた環境変数を戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fsp.rm(tempRootDir, { recursive: true, force: true });
  });

  // 【補足】信頼された設定から渡されるメディアのサイズ上限（コンストラクター第 2 引数）を検証するグループ。
  // maxInlineMediaBase64Bytes = 1 つのメディアの base64 文字数の上限、maxMediaResultBytes = ツール結果全体（JSON）のバイト数の上限。
  // 巨大な画像・PDF をそのまま LLM リクエストに載せてしまうのを防ぐための仕組み。
  describe('trusted media limits', () => {
    const limits = {
      maxInlineMediaBase64Bytes: 768 * 1024,
      maxMediaResultBytes: 896 * 1024,
    };
    const boundedTool = (overrides = {}) =>
      new ReadFileTool(
        makeConfig({ getFileReadCacheDisabled: () => true, ...overrides }),
        limits,
      );

    // 【補足】ファイルディスクリプター経由で読む経路（読み取り中にファイルが差し替えられても、開いたハンドルの内容を使う）でも
    // 上限が効くことを確認する。base64 は 3 バイト→4 文字なので、(上限/4)*3 バイトがちょうど上限。extra=1 なら 1 バイト超過。
    // withReadFile を差し替えて、ハンドル取得後にファイルを rename・置換し、超過時はハンドルを読みにすら行かないこと、
    // 最後にハンドルが閉じられている（EBADF）ことも確認する。Linux/macOS 限定。
    it.skipIf(!['linux', 'darwin'].includes(process.platform)).each([0, 1])(
      'applies the media ceiling to the borrowed PDF extent with %i extra bytes',
      async (extra) => {
        const bytes = Buffer.alloc(
          (limits.maxInlineMediaBase64Bytes / 4) * 3 + extra,
        );
        bytes.write('%PDF-1.7');
        const file = await put('borrowed.pdf', bytes);
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        let borrowed: fsp.FileHandle | undefined;
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) =>
          producer(request, async (source) => {
            if (source.kind !== 'descriptor')
              throw new Error('expected descriptor');
            borrowed = source.fileHandle;
            await fsp.rename(file, `${file}.original`);
            await fsp.writeFile(file, '%PDF-1.7\nreplacement');
            const reading = vi.spyOn(source.fileHandle, 'read');
            const result = await operation(source);
            if (extra) expect(reading).not.toHaveBeenCalled();
            return result;
          });
        const result = await read(
          file,
          boundedTool({
            getFileSystemService: () => service,
            getEffectiveInputModalities: () => ({ pdf: true }),
          }),
        );
        if (extra) {
          expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
          expect(result.llmContent).toContain('inline media byte limit');
          expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
        } else {
          expect(result.error).toBeUndefined();
          const inline = normalizeParts(result.llmContent)[0]?.inlineData;
          expect(inline?.data).toBe(bytes.toString('base64'));
        }
        await expect(borrowed!.stat()).rejects.toMatchObject({ code: 'EBADF' });
      },
    );

    // 【補足】ネイティブ PDF（テキスト化せずそのまま渡す）でも、上限ちょうどは受け入れて内容が一致し（SHA-256 で比較）、
    // 1 バイト追加すると FILE_TOO_LARGE で拒否されることを確認する。上限を渡さない既定設定なら同じファイルが読めることも確認する。
    it('accepts native PDF bytes at the exact base64 ceiling and refuses one decoded byte over', async () => {
      const bytes = Buffer.alloc((limits.maxInlineMediaBase64Bytes / 4) * 3);
      bytes.write('%PDF-1.7');
      const file = await put('native.pdf', bytes);
      const result = await read(file, boundedTool());
      expect(result.error).toBeUndefined();
      const inline = normalizeParts(result.llmContent)[0]?.inlineData;
      expect(inline?.mimeType).toBe('application/pdf');
      expect(inline?.displayName).toBe('native.pdf');
      expect(typeof inline?.data).toBe('string');
      expect(inline!.data!.length).toBe(limits.maxInlineMediaBase64Bytes);
      expect(
        createHash('sha256')
          .update(Buffer.from(inline!.data!, 'base64'))
          .digest('hex'),
      ).toBe(createHash('sha256').update(bytes).digest('hex'));
      await fsp.appendFile(file, 'x');
      const refused = await read(file, boundedTool());
      expect(refused.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(refused.llmContent).toContain('inline media byte limit');
      expect(refused.llmContent).not.toContain(
        'inline media result byte limit',
      );
      expect(JSON.stringify(refused)).not.toContain('inlineData');
      expect(
        (await read(file, new ReadFileTool(makeConfig()))).error,
      ).toBeUndefined();
    });

    // 【補足】音声ファイルにはツール単位の合計上限（maxMediaResultBytes）が適用されることを確認する。
    it('applies the tool-level aggregate limit to audio from a trusted config', async () => {
      const file = await put('clip.mp3', Buffer.alloc(589825));
      const result = await read(
        file,
        boundedTool({ getEffectiveInputModalities: () => ({ audio: true }) }),
      );
      expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(result.llmContent).toContain('inline media result byte limit');
    });

    // 【補足】結果のサイズは「JSON にしたときの UTF-8 バイト数」で測ることを確認する。
    // エスケープ（\"）やマルチバイト文字（ファイル名「文档」）があると文字数とバイト数がずれるので、
    // ちょうどのバイト数なら成功、1 バイト少ない上限なら拒否になることで境界を厳密に確かめている。
    it('measures complete JSON UTF-8 bytes, including escaped and multibyte metadata', async () => {
      const file = await put('文档.pdf', '%PDF-1.7');
      pdfMocks.getPDFPageCount.mockResolvedValue(2);
      pdfMocks.renderPDFPagesToImages.mockResolvedValue({
        success: true,
        images: [{ data: 'YWJj', mimeType: 'image/jpeg' }],
        bytesTruncated: true,
      });
      const overrides = {
        getEffectiveInputModalities: () => ({ image: true }),
        getFileReadCacheDisabled: () => true,
      };
      const baseline = await read(file, boundedTool(overrides));
      expect(baseline.error).toBeUndefined();
      expect(JSON.stringify(baseline)).toContain('inlineData');
      expect(JSON.stringify(baseline)).toContain('\\"');
      const bytes = Buffer.byteLength(JSON.stringify(baseline), 'utf8');
      expect(bytes).toBeGreaterThan(JSON.stringify(baseline).length);
      const config = makeConfig(overrides);
      const exact = new ReadFileTool(config, {
        ...limits,
        maxMediaResultBytes: bytes,
      });
      expect(await read(file, exact)).toEqual(baseline);
      const under = new ReadFileTool(config, {
        ...limits,
        maxMediaResultBytes: bytes - 1,
      });
      const refused = await read(file, under);
      expect(refused.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(JSON.stringify(refused)).not.toContain('inlineData');
    });

    // 【補足】各画像形式について、実際の画像バイトが届くこと（GIF はそのまま、他は必要なら再エンコード後もサイズが正しい）と、
    // 上限を 1 文字下回る設定では拒否されることを確認する。
    it.each(['png', 'jpeg', 'webp', 'gif'] as const)(
      'delivers actual %s bytes and refuses an oversized rendered/raw result',
      async (format) => {
        const source = await sharp({
          create: { width: 2, height: 3, channels: 3, background: '#246080' },
        })
          .toFormat(format)
          .toBuffer();
        const file = await put(`tiny.${format}`, source);
        const result = await read(file, boundedTool());
        const inline = normalizeParts(result.llmContent).find(
          (part) => part.inlineData,
        )?.inlineData;
        expect(inline?.data).toBeTruthy();
        const decoded = Buffer.from(inline!.data!, 'base64');
        expect(await sharp(decoded).metadata()).toMatchObject({
          width: 2,
          height: 3,
        });
        if (format === 'gif') expect(decoded).toEqual(source);
        const refused = await read(
          file,
          new ReadFileTool(makeConfig(), {
            ...limits,
            maxInlineMediaBase64Bytes: inline!.data!.length - 1,
          }),
        );
        expect(refused.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(JSON.stringify(refused)).not.toContain('inlineData');
      },
    );

    // 【補足】テキスト・SVG・ノートブック・テキスト抽出された PDF はメディアではないので、メディア上限（1 バイト）が適用されないことを確認する。
    it.each(['text.txt', 'shape.svg', 'cells.ipynb', 'text.pdf'])(
      'does not apply media-result limits to %s',
      async (name) => {
        const contents = name.endsWith('ipynb')
          ? notebookJson([codeCell('x'.repeat(1024), 1, 'output')])
          : name.endsWith('pdf')
            ? '%PDF-1.7'
            : 'x'.repeat(1024);
        const file = await put(name, contents);
        pdfMocks.getPDFPageCount.mockResolvedValue(1);
        pdfMocks.extractPDFText.mockResolvedValue({
          success: true,
          text: 'x'.repeat(1024),
        });
        const result = await read(
          file,
          new ReadFileTool(
            makeConfig({ getEffectiveInputModalities: () => ({}) }),
            { maxInlineMediaBase64Bytes: 1, maxMediaResultBytes: 1 },
          ),
        );
        expect(result.error).toBeUndefined();
        expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(1);
        expect(JSON.stringify(result)).not.toContain('inlineData');
      },
    );

    // 【補足】ページ指定（1-10）が文書の範囲を超えた場合: ページ数が分かれば実際にレンダリングできた範囲を伝え、
    // ページ数が不明（null）ならエラーにすることを確認する。
    it.each([2, null])(
      'handles a rendered range beyond the document with page count %s',
      async (pageCount) => {
        const file = await put('scan.pdf', '%PDF-1.7');
        pdfMocks.getPDFPageCount.mockResolvedValue(pageCount);
        pdfMocks.renderPDFPagesToImages.mockResolvedValue({
          success: true,
          images: [
            { data: 'YWJj', mimeType: 'image/jpeg' },
            { data: 'YWJj', mimeType: 'image/jpeg' },
          ],
          bytesTruncated: false,
        });
        const result = await read(
          { file_path: file, pages: '1-10' },
          boundedTool({ getEffectiveInputModalities: () => ({ image: true }) }),
        );
        if (pageCount === null) {
          expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        } else {
          expect(result.error).toBeUndefined();
          expect(
            normalizeParts(result.llmContent).filter((part) => part.inlineData),
          ).toHaveLength(2);
          expect(JSON.stringify(result.llmContent)).toContain(
            'The document has 2 pages; rendered pages 1-2.',
          );
        }
      },
    );

    // 【補足】要求したページ範囲がすべてレンダリングできたときは、ページ数の問い合わせも「省略しました」の注記も不要であることを確認する（無駄な処理をしない）。
    it('does not probe the page count or add a notice for a complete range', async () => {
      const file = await put('scan.pdf', '%PDF-1.7');
      pdfMocks.renderPDFPagesToImages.mockResolvedValue({
        success: true,
        images: [
          { data: 'YWJj', mimeType: 'image/jpeg' },
          { data: 'YWJj', mimeType: 'image/jpeg' },
        ],
        bytesTruncated: false,
      });
      const result = await read(
        { file_path: file, pages: '1-2' },
        boundedTool({ getEffectiveInputModalities: () => ({ image: true }) }),
      );
      expect(result.error).toBeUndefined();
      expect(normalizeParts(result.llmContent)).toHaveLength(2);
      expect(JSON.stringify(result.llmContent)).not.toContain(
        'The document has',
      );
      expect(pdfMocks.getPDFPageCount).not.toHaveBeenCalled();
    });

    // 【補足】サイズ上限でページが途中までしかレンダリングできなかった場合の扱いを確認する:
    // 1. ページ未指定（暗黙の全体）なら、先頭から入った分だけ返し「後のページは省略」と通知する
    // 2. ページを明示指定（1-2）して収まらなければ FILE_TOO_LARGE で拒否する
    // 3. 上限ではなく単に枚数が足りない（bytesTruncated: false）なら READ_CONTENT_FAILURE
    // 4. 1 ページ目からして大きすぎる（tooLarge）なら FILE_TOO_LARGE とそのメッセージ
    // Linux/macOS ではパスではなく read 関数を持つソース（開いたファイルハンドル）がレンダラーに渡る。
    it('rejects an explicit incomplete rendered range but announces an implicit whole-page prefix', async () => {
      const file = await put('scan.pdf', '%PDF-1.7');
      pdfMocks.getPDFPageCount.mockResolvedValue(2);
      pdfMocks.renderPDFPagesToImages.mockResolvedValue({
        success: true,
        images: [{ data: 'YWJj', mimeType: 'image/jpeg' }],
        bytesTruncated: true,
      });
      const mediaTool = boundedTool({
        getEffectiveInputModalities: () => ({ image: true }),
      });
      const prefix = await read(file, mediaTool);
      expect(prefix.error).toBeUndefined();
      expect(JSON.stringify(prefix.llmContent)).toContain(
        'later pages were omitted',
      );
      const explicit = await read({ file_path: file, pages: '1-2' }, mediaTool);
      expect(explicit.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(pdfMocks.renderPDFPagesToImages).toHaveBeenLastCalledWith(
        ['linux', 'darwin'].includes(process.platform)
          ? expect.objectContaining({ read: expect.any(Function) })
          : file,
        {
          firstPage: 1,
          lastPage: 2,
          signal: abortSignal,
          maxTotalBase64Bytes: limits.maxInlineMediaBase64Bytes,
        },
      );
      pdfMocks.renderPDFPagesToImages.mockResolvedValue({
        success: true,
        images: [{ data: 'YWJj', mimeType: 'image/jpeg' }],
        bytesTruncated: false,
      });
      const shortRange = await read(
        { file_path: file, pages: '1-2' },
        mediaTool,
      );
      expect(shortRange.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
      expect(JSON.stringify(shortRange)).not.toContain('inlineData');
      pdfMocks.renderPDFPagesToImages.mockResolvedValue({
        success: false,
        error: 'first page too large',
        tooLarge: true,
      });
      const tooLarge = await read(file, mediaTool);
      expect(tooLarge.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(tooLarge.llmContent).toBe('first page too large');
    });

    // 【補足】PDF 処理の各段階（ページ数取得・テキスト抽出・レンダリング）で中断された場合、
    // 次のフォールバック処理に進まず中断エラーを伝えることを確認する（キャンセル後に重い処理を続けないため）。
    it.each(['page-count', 'text', 'render'])(
      'propagates abort after %s without another fallback',
      async (stage) => {
        const file = await put('scan.pdf', '%PDF-1.7');
        const controller = new AbortController();
        pdfMocks.getPDFPageCount.mockResolvedValue(1);
        const target =
          stage === 'page-count'
            ? pdfMocks.getPDFPageCount
            : stage === 'text'
              ? pdfMocks.extractPDFText
              : pdfMocks.renderPDFPagesToImages;
        target.mockImplementation(async () => {
          controller.abort();
          return stage === 'page-count'
            ? null
            : { success: false, error: 'cancelled' };
        });
        await expect(
          read(
            file,
            boundedTool({
              getEffectiveInputModalities: () => ({ image: true }),
            }),
            controller.signal,
          ),
        ).rejects.toThrow(/abort/i);
        expect(pdfMocks.getPDFPageCount).toHaveBeenCalledWith(
          ['linux', 'darwin'].includes(process.platform)
            ? expect.objectContaining({ read: expect.any(Function) })
            : file,
          controller.signal,
        );
        if (stage !== 'page-count')
          expect(pdfMocks.extractPDFText).toHaveBeenCalledWith(
            pdfMocks.getPDFPageCount.mock.calls[0]![0],
            {
              signal: controller.signal,
            },
          );
        if (stage !== 'render')
          expect(pdfMocks.renderPDFPagesToImages).not.toHaveBeenCalled();
      },
    );
  });

  // 【補足】build/execute 時のファイル読み取りの一貫性を検証するグループ。
  // 主に「パスで開いたファイルハンドル（ディスクリプター）を最後まで使い、途中でパスの中身が差し替えられても
  // 最初に開いたファイルを読む」こと（TOCTOU: 確認と使用の間の競合への対策）と、FileReadCache の読了記録の整合性を確認する。
  describe('build', () => {
    // 【補足】各種別（テキスト・SVG・ノートブック・PDF・音声・動画）で、読み取り中にパスを別ファイルへ差し替えても
    // 元のファイル（ORIGINAL）の内容が返り、借りたハンドルは最後に閉じられる（EBADF）ことを確認する。
    it.skipIf(!['linux', 'darwin'].includes(process.platform)).each([
      ['source.txt', 'ORIGINAL', 'REPLACEMENT', 'ORIGINAL'],
      [
        'source.svg',
        '<svg>ORIGINAL</svg>',
        '<svg>REPLACEMENT</svg>',
        'ORIGINAL',
      ],
      [
        'source.ipynb',
        notebookJson([
          { cell_type: 'markdown', source: ['ORIGINAL'], metadata: {} },
        ]),
        notebookJson([
          { cell_type: 'markdown', source: ['REPLACEMENT'], metadata: {} },
        ]),
        'ORIGINAL',
      ],
      [
        'source.pdf',
        '%PDF-1.7\nORIGINAL',
        '%PDF-1.7\nREPLACEMENT',
        Buffer.from('%PDF-1.7\nORIGINAL').toString('base64'),
      ],
      [
        'source.mp3',
        'ORIGINAL-AUDIO',
        'REPLACEMENT-AUDIO',
        Buffer.from('ORIGINAL-AUDIO').toString('base64'),
      ],
      [
        'source.mp4',
        'ORIGINAL-VIDEO',
        'REPLACEMENT-VIDEO',
        Buffer.from('ORIGINAL-VIDEO').toString('base64'),
      ],
    ])(
      'keeps the actual Standard source through %s processing',
      async (name, original, replacement, expected) => {
        const filePath = path.join(tempRootDir, name);
        await fsp.writeFile(filePath, original);
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        let borrowed: fsp.FileHandle | undefined;
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) =>
          producer(request, async (source) => {
            if (source.kind !== 'descriptor')
              throw new Error('expected ordinary descriptor producer');
            borrowed = source.fileHandle;
            await fsp.rename(filePath, `${filePath}.original`);
            await fsp.writeFile(filePath, replacement);
            return operation(source);
          });
        const boundTool = new ReadFileTool(
          makeConfig({
            getFileSystemService: () => service,
            getContentGeneratorConfig: () => ({ modalities: allModalities }),
          }),
        );
        const result = await boundTool
          .build({ file_path: filePath, ...nullPagination })
          .execute(abortSignal);
        expect(JSON.stringify(result.llmContent)).toContain(expected);
        expect(result.error).toBeUndefined();
        await expect(borrowed!.stat()).rejects.toMatchObject({ code: 'EBADF' });
      },
    );

    // 【補足】PNG の概要レンダリング（縮小画像の生成）も、差し替え後の 3x2 ではなく元の 11x7 の画像を使うことを確認する。
    it.skipIf(!['linux', 'darwin'].includes(process.platform))(
      'uses the original PNG for the actual overview renderer',
      async () => {
        const filePath = path.join(tempRootDir, 'source.png');
        await sharp({
          create: { width: 11, height: 7, channels: 3, background: '#ff0000' },
        })
          .png()
          .toFile(filePath);
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) =>
          producer(request, async (source) => {
            await fsp.rename(filePath, `${filePath}.original`);
            await sharp({
              create: {
                width: 3,
                height: 2,
                channels: 3,
                background: '#0000ff',
              },
            })
              .png()
              .toFile(filePath);
            return operation(source);
          });
        const boundTool = new ReadFileTool(
          makeConfig({
            getFileSystemService: () => service,
            getContentGeneratorConfig: () => ({ modalities: allModalities }),
          }),
        );
        const result = await boundTool
          .build({ file_path: filePath, ...nullPagination })
          .execute(abortSignal);
        expect(JSON.stringify(result.llmContent)).toContain(
          'oriented source: 11x7',
        );
        expect(result.error).toBeUndefined();
      },
    );

    // 【補足】Omni モード（メディアをパス名で渡す配信方式）でも、ファイル読み取りは必ず withReadFile（読み取りの入口）を通ることを確認する。
    it('enters the installed producer even when Omni selects pathname delivery', async () => {
      const filePath = path.join(tempRootDir, 'omni.txt');
      await fsp.writeFile(filePath, 'ordinary text');
      const service = new StandardFileSystemService();
      const producer = vi.spyOn(service, 'withReadFile');
      const boundTool = new ReadFileTool(
        makeConfig({
          getFileSystemService: () => service,
          isOmniEnabled: () => true,
        }),
      );
      const result = await boundTool
        .build({ file_path: filePath, ...nullPagination })
        .execute(abortSignal);
      expect(producer).toHaveBeenCalledWith(
        expect.objectContaining({ mediaDelivery: 'omni' }),
        expect.any(Function),
      );
      expect(result.llmContent).toBe('ordinary text');
    });

    // 【補足】読み取り結果を返す前に失敗・遅延キャンセルが起きたら、いったん記録した読了記録を無効化（unknown）することを確認する。
    // 結果がモデルに届いていないのに「読了済み」が残ると、edit ツールが未読のファイルを編集できてしまうため。
    it
      .skipIf(!['linux', 'darwin'].includes(process.platform))
      .each(['owner failure', 'late cancellation'])(
      'invalidates an unreturned read after %s',
      async (cause) => {
        const filePath = path.join(tempRootDir, 'owner-result.txt');
        await fsp.writeFile(filePath, 'content');
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        const controller = new AbortController();
        const failure = new Error(cause);
        let borrowed: fsp.FileHandle | undefined;
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) => {
          const result = await producer(request, (source) => {
            if (source.kind !== 'descriptor') throw new Error('expected fd');
            borrowed = source.fileHandle;
            return operation(source);
          });
          expect(fileReadCache.check(await fsp.stat(filePath)).state).toBe(
            'fresh',
          );
          if (cause === 'owner failure') throw failure;
          controller.abort(failure);
          return result;
        };
        const boundTool = new ReadFileTool(
          makeConfig({ getFileSystemService: () => service }),
        );
        await expect(
          boundTool
            .build({ file_path: filePath, ...nullPagination })
            .execute(controller.signal),
        ).rejects.toBe(failure);
        expect(fileReadCache.check(await fsp.stat(filePath)).state).toBe(
          'unknown',
        );
        await expect(borrowed!.stat()).rejects.toMatchObject({ code: 'EBADF' });
      },
    );

    // 【補足】FileReadCache.clear()（履歴の全消去。世代番号が進む）より前に始まった古い読み取りが後から完了・失敗しても、
    // クリア後に新しく確立した読了記録（後継の権限）を上書き・無効化しないことを確認する。
    // 手順: 1) 古い読み取りを read の途中で一時停止 → 2) clear() → 3) 新しい読み取りで fresh を確立 →
    // 4) 古い読み取りを再開して完了/失敗させる → 5) 新しい記録が変わっていないことを確認。
    // entered / release は Promise の resolve 関数を外に取り出して、テストから任意のタイミングで進めるための仕掛け。
    it.skipIf(!['linux', 'darwin'].includes(process.platform)).each([
      ['other file', false],
      ['same file', false],
      ['same file', true],
    ] as const)(
      'keeps replacement-history read authority when an old read settles: %s, failure=%s',
      async (target, ownerFailure) => {
        const oldPath = await put('old-generation.txt', 'old owner bytes');
        const healthyPath =
          target === 'same file'
            ? oldPath
            : await put('healthy-generation.txt', 'healthy owner bytes');
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const failure = new Error('old read owner failed after replacement');
        let first = true;
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) => {
          const isOld = first;
          first = false;
          const result = await producer(request, async (source) => {
            if (isOld) {
              if (source.kind !== 'descriptor')
                throw new Error('expected ordinary descriptor');
              const actualRead = source.fileHandle.read.bind(source.fileHandle);
              let paused = false;
              Object.assign(source.fileHandle, {
                read: async (
                  buffer: Buffer,
                  offset: number,
                  length: number,
                  position: number,
                ) => {
                  const result = await actualRead(
                    buffer,
                    offset,
                    length,
                    position,
                  );
                  if (!paused) {
                    paused = true;
                    entered();
                    await held;
                  }
                  return result;
                },
              });
            }
            return operation(source);
          });
          if (isOld && ownerFailure) throw failure;
          return result;
        };
        const boundTool = new ReadFileTool(
          makeConfig({ getFileSystemService: () => service }),
        );
        const writes = vi.spyOn(fileReadCache, 'recordRead');
        // （訳）意図的に失敗させる読み取りが確定する前に、reject を受け取るハンドラーを付けておく。
        // 【補足】先に .then(成功, 失敗) を付けないと、未処理の Promise reject として vitest がエラー扱いにしてしまう。
        // Attach the rejection observer before any intentionally failing owner settles.
        const old = read(oldPath, boundTool).then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error }),
        );
        try {
          await started;
          const oldGeneration = fileReadCache.getClearGeneration();
          fileReadCache.clear();
          expect(fileReadCache.getClearGeneration()).toBeGreaterThan(
            oldGeneration,
          );
          expect(fileReadCache.check(await fsp.stat(oldPath)).state).toBe(
            'unknown',
          );
          const healthy = await read(healthyPath, boundTool);
          expect(healthy.error).toBeUndefined();
          expect(healthy.llmContent).toBe(
            target === 'same file' ? 'old owner bytes' : 'healthy owner bytes',
          );
          const current = fileReadCache.check(await fsp.stat(healthyPath));
          expect(current.state).toBe('fresh');
          if (current.state !== 'fresh')
            throw new Error('healthy read did not establish authority');
          const entry = { ...current.entry };
          expect(writes).toHaveBeenCalledTimes(1);
          release();
          const settled = await old;
          if (ownerFailure) expect(settled.error).toBe(failure);
          else expect(settled.result?.error).toBeUndefined();
          // （訳）遅れて来た記録も、遅れて来たエラー時の後始末も、後継の読了記録を変えてはならない。
          // Neither late recording nor late error cleanup may alter successor authority.
          expect(writes).toHaveBeenCalledTimes(1);
          expect(fileReadCache.check(await fsp.stat(healthyPath))).toEqual({
            state: 'fresh',
            entry,
          });
          if (target === 'other file')
            expect(fileReadCache.check(await fsp.stat(oldPath)).state).toBe(
              'unknown',
            );
        } finally {
          release();
          await old;
          writes.mockRestore();
        }
      },
    );

    // 【補足】上と似たケースで、古い読み取りが「記録まで済ませた後」に失敗した場合でも、クリア後の同じファイルの健全な読了記録を
    // 無効化（invalidate）しないことを確認する。
    it('does not invalidate a healthy same-file read when an old recorded owner fails after history clear', async () => {
      const filePath = await put(
        'recorded-before-clear.txt',
        'same file bytes',
      );
      const service = new StandardFileSystemService();
      const producer = service.withReadFile.bind(service);
      let entered!: () => void;
      let release!: () => void;
      const recorded = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const failure = new Error(
        'old owner rejected its already-recorded result',
      );
      let first = true;
      service.withReadFile = async <T>(
        request: FileReadRequest,
        operation: (source: FileReadSource) => Promise<T>,
      ) => {
        const isOld = first;
        first = false;
        const result = await producer(request, operation);
        if (isOld) {
          // （訳）この時点で、実際の Read 処理は既に recordedStats を設定している。
          // The real Read operation has already assigned recordedStats here.
          expect(fileReadCache.check(await fsp.stat(filePath)).state).toBe(
            'fresh',
          );
          entered();
          await held;
          throw failure;
        }
        return result;
      };
      const boundTool = new ReadFileTool(
        makeConfig({ getFileSystemService: () => service }),
      );
      const writes = vi.spyOn(fileReadCache, 'recordRead');
      const invalidations = vi.spyOn(fileReadCache, 'invalidate');
      const old = read(filePath, boundTool).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      );
      try {
        await recorded;
        expect(writes).toHaveBeenCalledTimes(1);
        const generation = fileReadCache.getClearGeneration();
        fileReadCache.clear();
        expect(fileReadCache.getClearGeneration()).toBeGreaterThan(generation);
        const healthy = await read(filePath, boundTool);
        expect(healthy.error).toBeUndefined();
        expect(healthy.llmContent).toBe('same file bytes');
        const current = fileReadCache.check(await fsp.stat(filePath));
        expect(current.state).toBe('fresh');
        if (current.state !== 'fresh')
          throw new Error('healthy read did not record');
        const entry = { ...current.entry };
        expect(writes).toHaveBeenCalledTimes(2);
        release();
        expect((await old).error).toBe(failure);
        expect(invalidations).not.toHaveBeenCalled();
        expect(fileReadCache.check(await fsp.stat(filePath))).toEqual({
          state: 'fresh',
          entry,
        });
      } finally {
        release();
        await old;
        writes.mockRestore();
        invalidations.mockRestore();
      }
    });

    // 【補足】全文を読んだ記録がある状態で、後の部分読み取りが記録前に失敗しても、以前の「全文読了」記録は消さないことを確認する。
    it.skipIf(!['linux', 'darwin'].includes(process.platform))(
      'keeps a prior full read when a later read fails before recording',
      async () => {
        const filePath = path.join(tempRootDir, 'prior-read.txt');
        await fsp.writeFile(filePath, 'line1\nline2\n');
        const service = new StandardFileSystemService();
        const boundTool = new ReadFileTool(
          makeConfig({ getFileSystemService: () => service }),
        );
        await boundTool
          .build({ file_path: filePath, ...nullPagination })
          .execute(abortSignal);
        const recorded = fileReadCache.check(await fsp.stat(filePath));
        expect(recorded.state).toBe('fresh');
        service.withReadFile = async () => {
          throw new Error('cancelled before record');
        };
        await expect(
          boundTool
            .build({ file_path: filePath, offset: 1, limit: 1 })
            .execute(abortSignal),
        ).rejects.toThrow('cancelled before record');
        const after = fileReadCache.check(await fsp.stat(filePath));
        expect(after.state).toBe('fresh');
        if (after.state === 'fresh') {
          expect(after.entry.lastReadWasFull).toBe(true);
        }
      },
    );

    // 【補足】ここから 3 件は、ツール説明文（モデルに見せる description）が、現在のモデルが対応するモダリティ（音声・動画など）に
    // 応じて変わることを確認する。非対応モデルに「動画を読める」と約束すると、モデルが無駄な呼び出しをしてしまうため。
    it('advertises audio and video support to the model', () => {
      expect(tool.description).toContain('audio, video');
      expect(tool.description).toContain(
        'selected model to support the corresponding modality',
      );
    });

    it('recomputes the schema description from live modalities', () => {
      // （訳）モデルが実際に受け取る宣言は `schema` から来ており、これは読むたびに再計算される。そのため現在のモデルのモダリティを反映する。
      // The declaration the model actually receives comes from `schema`, which
      // is recomputed on read — so it reflects the current model's modalities.
      expect(tool.schema.description).toContain('audio, video');
      expect(tool.schema.description).toContain('watch a video');
    });

    it('omits audio/video for a text-only model (no false clip-read promise)', () => {
      const textOnlyConfig = {
        getEffectiveInputModalities: () => ({ image: true, pdf: true }),
      } as unknown as Config;
      const textTool = new ReadFileTool(textOnlyConfig);
      for (const desc of [textTool.description, textTool.schema.description]) {
        expect(desc).toContain(
          'text, images (PNG, JPG, GIF, WEBP, SVG, BMP), PDF files',
        );
        expect(desc).not.toContain('audio, video');
        expect(desc).not.toContain('watch a video');
        expect(desc).not.toContain('read_file on the resulting clip');
      }
    });

    // 【補足】有効なパスなら invocation が作られることを確認する（ワークスペース内・プロジェクトの一時ディレクトリ・OS の一時ディレクトリ）。
    it.each([
      [
        'should return an invocation for valid params (absolute path within root)',
        'test.txt',
      ],
      [
        'should allow access to files in project temp directory',
        path.join('.temp', 'temp-file.txt'),
      ],
      [
        'should build an invocation for files in the OS temp directory',
        path.join(os.tmpdir(), 'pr-review-context.md'),
      ],
    ])('%s', (_title, file) => {
      const result = tool.build({ file_path: inRoot(file) });
      expect(typeof result).not.toBe('string');
    });

    // 【補足】ワークスペース外のパスも build 自体は通る（外部パス対応。可否は後の権限判定で 'ask' になる）こと、offset 0 も許可されることを確認する。
    // `it.each<[string, Partial<ReadFileToolParams>]>` はジェネリクスで各行の型を指定している。Partial<T> は T の全プロパティを省略可能にした型。
    it.each<[string, Partial<ReadFileToolParams>]>([
      [
        'should allow path outside root (external path support)',
        { file_path: '/outside/root.txt' },
      ],
      [
        'should allow path completely outside workspace (external path support)',
        { file_path: '/completely/outside/path.txt' },
      ],
      ['should allow zero offset', { offset: 0 }],
    ])('%s', (_title, params) => {
      expect(
        tool.build({ file_path: inRoot('test.txt'), ...params }),
      ).toBeDefined();
    });

    // 【補足】不正なパラメータ（相対パス、空パス、負・小数の offset、0 以下・小数の limit）で build が例外を投げることを確認する。
    // 'params/... must be integer' は JSON スキーマ検証（integer 型）からのメッセージ。
    it.each<[string, Partial<ReadFileToolParams>, string | RegExp]>([
      [
        'should throw error if file path is relative',
        { file_path: 'relative/path.txt' },
        'File path must be absolute, but was relative: relative/path.txt. You must provide an absolute path.',
      ],
      [
        'should throw error if path is empty',
        { file_path: '' },
        /The 'file_path' parameter must be non-empty./,
      ],
      [
        'should throw error if offset is negative',
        { offset: -1 },
        'Offset must be a non-negative integer',
      ],
      [
        'should throw error if offset is fractional',
        { offset: 1.5 },
        'params/offset must be integer',
      ],
      [
        'should throw error if limit is not positive (0)',
        { limit: 0 },
        'Limit must be a positive integer',
      ],
      [
        'should throw error if limit is not positive (-1)',
        { limit: -1 },
        'Limit must be a positive integer',
      ],
      [
        'should throw error if limit is fractional (0.5)',
        { limit: 0.5 },
        'params/limit must be integer',
      ],
      [
        'should throw error if limit is fractional (1.5)',
        { limit: 1.5 },
        'params/limit must be integer',
      ],
    ])('%s', (_title, params, error) => {
      expect(() =>
        tool.build({ file_path: inRoot('test.txt'), ...params }),
      ).toThrow(error);
    });

    // 【補足】LLM が `my\ file.txt` のようにシェル用にエスケープしたパスを渡しても、空白入りの実パスに戻すことを確認する。
    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped spaces in file_path',
      () => {
        const invocation = tool.build({ file_path: inRoot('my\\ file.txt') });
        expect(invocation).toBeDefined();
        expect(invocation.params.file_path).toBe(inRoot('my file.txt'));
      },
    );

    // 【補足】.ipynb ではページング指定（offset/limit/pages）が使えないので、検証エラーに「これで再試行して」という
    // JSON（全部 null）を含め、それをそのまま build できることを確認する。モデルが自力でリカバリーできるようにするため。
    // %j は値を JSON 形式でテスト名に埋め込む書式。
    it.each([
      { offset: 0 },
      { offset: -1 },
      { limit: 10 },
      { limit: 0 },
      { limit: -1 },
      { offset: 0, limit: 2000, pages: '' },
      { pages: '1' },
      { pages: 'invalid' },
    ])('gives a nullable notebook retry for %j', (pagination) => {
      const filePath = inRoot('test "quoted".IPYNB');
      const error = tool.validateToolParams({
        file_path: filePath,
        ...pagination,
      });

      expect(error).toContain(
        "For Jupyter notebooks (.ipynb), omit 'offset', 'limit', and 'pages' or set them to null.",
      );
      const retry = JSON.parse(error!.split('Retry with: ')[1]);
      expect(retry).toEqual({ file_path: filePath, ...nullPagination });
      expect(() => tool.build(retry)).not.toThrow();
    });

    // 【補足】ノートブックで null が指定されたページングは undefined に正規化され、指定なしと同じに扱われることを確認する。
    it.each([
      { offset: null },
      { limit: null },
      { pages: null },
      nullPagination,
    ])('normalizes nullable notebook pagination %j', (pagination) => {
      const invocation = tool.build({
        file_path: inRoot('test.ipynb'),
        ...pagination,
      });
      expect(invocation.params.offset).toBeUndefined();
      expect(invocation.params.limit).toBeUndefined();
      expect(invocation.params.pages).toBeUndefined();
      expect(invocation.getDescription()).toBe('test.ipynb');
      expect(invocation.toolLocations()).toEqual([
        { path: invocation.params.file_path, line: undefined },
      ]);
    });

    // 【補足】strict モード（全プロパティ必須・追加プロパティ禁止）のスキーマでも、null のページングを受け入れることを確認する。
    // 一部の LLM プロバイダーの strict な関数呼び出しでは「省略」ができず null を送ってくるため。
    it('accepts null pagination when strict mode requires every property', () => {
      const schema = {
        ...(tool.schema.parametersJsonSchema as Record<string, unknown>),
        required: ['file_path', 'offset', 'limit', 'pages'],
        additionalProperties: false,
      };
      const validate = (file_path: string | null) =>
        SchemaValidator.validate(schema, { file_path, ...nullPagination });
      expect(validate(inRoot('test.ipynb'))).toBeNull();
      expect(validate(null)).not.toBeNull();
    });

    // 【補足】ノートブックでは空文字・空白だけの pages は許可する（指定なしとみなす）。
    it.each(['', '   '])('allows empty notebook pages (%j)', (pages) => {
      expect(() =>
        tool.build({ file_path: inRoot('test.ipynb'), pages }),
      ).not.toThrow();
    });
  });

  // 【補足】既定の権限判定: ワークスペース内や Qwen 管理下の特定ディレクトリ（一時ディレクトリ・拡張機能・プラン・サブエージェントの記録）は 'allow'、
  // それ以外（ワークスペース外、~/.qwen/settings.json、OS の一時ディレクトリ直下）は 'ask' になることを確認する。
  describe('getDefaultPermission', () => {
    it.each([
      ['should return allow for paths within workspace', 'test.txt', 'allow'],
      [
        'should return ask for paths outside workspace',
        '/outside/workspace/file.txt',
        'ask',
      ],
      [
        'should return allow for paths within temp directory',
        path.join('.temp', 'temp-file.txt'),
        'allow',
      ],
      [
        'should return allow for paths within the global qwen temp directory',
        path.join(Storage.getGlobalTempDir(), 'temp-file.txt'),
        'allow',
      ],
      [
        'should return allow for paths within the user extensions directory',
        path.join(Storage.getUserExtensionsDir(), 'my-ext', 'index.js'),
        'allow',
      ],
      [
        'should return allow for saved plan files under the plans directory',
        path.join(os.homedir(), '.qwen', 'plans', 'session-1.md'),
        'allow',
      ],
      [
        'should still return ask for ~/.qwen files outside the plans directory',
        path.join(os.homedir(), '.qwen', 'settings.json'),
        'ask',
      ],
      [
        'should return ask for paths directly under the OS temp directory',
        path.join(os.tmpdir(), 'pr-review-context.md'),
        'ask',
      ],
      [
        'should return allow for paths within the subagent transcripts dir',
        path.join('.project', 'subagents', 'session-1', 'agent-a.jsonl'),
        'allow',
      ],
    ])('%s', async (_title, file, expected) => {
      const invocation = tool.build({ file_path: inRoot(file) });
      expect(await invocation.getDefaultPermission()).toBe(expected);
    });
  });

  // 【補足】ツール呼び出しの表示用説明が、ワークスペースからの正規化された相対パスになることを確認する。
  describe('getDescription', () => {
    it.each([
      [
        'should return relative path without limit/offset',
        path.join('sub', 'dir', 'file.txt'),
        path.join('sub', 'dir', 'file.txt'),
      ],
      [
        'should handle non-normalized file paths correctly',
        path.join('sub', 'dir', '..', 'dir', 'file.txt'),
        path.join('sub', 'dir', 'file.txt'),
      ],
      ['should return . if path is the root directory', '', '.'],
    ])('%s', (_title, file, expected) => {
      const invocation = tool.build({ file_path: inRoot(file) });
      expect(typeof invocation).not.toBe('string');
      expect(invocation.getDescription()).toBe(expected);
    });
  });

  // 【補足】execute()（実際の読み取り）を検証するグループ。エラーの種類と表示文言、テキスト・画像・PDF などの出力形式、
  // キャンセル時の振る舞いと読了記録を確認する。
  describe('execute', () => {
    // 【補足】toEqual で結果オブジェクト全体を比較し、モデル向け（llmContent）・ユーザー向け（returnDisplay）・エラー種別がすべて期待どおりか確認する。
    it('should return error if file does not exist', async () => {
      const filePath = inRoot('nonexistent.txt');
      expect(await read(filePath)).toEqual({
        llmContent:
          'Could not read file because no file was found at the specified path.',
        returnDisplay: 'File not found.',
        error: {
          message: `File not found: ${filePath}`,
          type: ToolErrorType.FILE_NOT_FOUND,
        },
      });
    });

    it('should return success result for a text file', async () => {
      const fileContent = 'This is a test file.';
      const filePath = await put('textfile.txt', fileContent);
      expect(await read(filePath)).toEqual({
        llmContent: fileContent,
        returnDisplay: '',
      });
    });

    it.skipIf(process.platform === 'win32')(
      'should read a file with spaces in its name when given an escaped path',
      async () => {
        const fileContent = 'Content with spaces in filename.';
        await put('my spaced read.txt', fileContent);

        // （訳）エスケープしたパスを渡す（LLM が @ 補完の結果からそのように渡すことがある）。
        // Pass an ESCAPED path (as the LLM might from at-completion)
        expect(await read(inRoot('my\\ spaced\\ read.txt'))).toEqual({
          llmContent: fileContent,
          returnDisplay: '',
        });
      },
    );

    it('should return error if path is a directory', async () => {
      const dirPath = inRoot('directory');
      await fsp.mkdir(dirPath);
      expect(await read(dirPath)).toEqual({
        llmContent:
          'Could not read file because the provided path is a directory, not a file.',
        returnDisplay: 'Path is a directory.',
        error: {
          message: `Path is a directory, not a file: ${dirPath}`,
          type: ToolErrorType.TARGET_IS_DIRECTORY,
        },
      });
    });

    // 【補足】10MB を超えるテキストでも失敗せず、切り詰めて読めることを確認する（1 行しかないので「少なくとも 1 行」と表示）。
    it('should read and truncate a text file larger than 10MB', async () => {
      const filePath = await put('largefile.txt', 'x'.repeat(11 * 1024 * 1024));
      const result = await read(filePath);
      expect(result.error).toBeUndefined();
      expect(result.returnDisplay).toBe(
        'Read lines 1-1 of at least 1 from largefile.txt (truncated)',
      );
      expect(result.llmContent).toContain(
        'Showing lines 1-1 of at least 1 total lines',
      );
      expect(result.llmContent).toContain('... [truncated]');
    });

    // 【補足】既に中断済みのシグナルなら、読み取り前に中断エラーを投げることを確認する。
    it('should propagate an aborted signal before reading', async () => {
      const filePath = await put('abort.txt', 'content');
      const controller = new AbortController();
      controller.abort();

      await expect(read(filePath, tool, controller.signal)).rejects.toThrow(
        /abort/i,
      );
    });

    // 【補足】withReadFile を持たない（委譲型の）ファイルシステムサービスで、キャンセル後に読み取りが返ってきても、
    // 読了記録をしないことを確認する。結果はモデルに届かないのに記録すると、未読なのに編集できてしまうため。
    it('does not cache a delegated read that returns after cancellation', async () => {
      const filePath = path.join(tempRootDir, 'delegated-late-read.txt');
      await fsp.writeFile(filePath, 'content', 'utf-8');
      let release!: (result: { content: string }) => void;
      const response = new Promise<{ content: string }>((resolve) => {
        release = resolve;
      });
      const service = Object.assign(new StandardFileSystemService(), {
        withReadFile: undefined,
      });
      const read = vi
        .spyOn(service, 'readTextFile')
        .mockReturnValueOnce(response);
      const recordRead = vi.spyOn(fileReadCache, 'recordRead');
      const controller = new AbortController();
      const delegatedTool = new ReadFileTool(
        makeConfig({ getFileSystemService: () => service }),
      );
      const running = delegatedTool
        .build({ file_path: filePath, offset: 0, limit: 20 })
        .execute(controller.signal)
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        controller.abort();
        release({ content: 'late content' });
        expect(await running).toEqual({ error: controller.signal.reason });
        expect(recordRead).not.toHaveBeenCalled();
      } finally {
        release({ content: 'late content' });
        await running;
        read.mockRestore();
      }
    });

    // 【補足】ディスクリプター経路でも同様に、キャンセル後に戻った読み取りは記録せず、ハンドルも閉じる（EBADF）ことを確認する。
    it.skipIf(!['linux', 'darwin'].includes(process.platform))(
      'does not cache a read that returns after cancellation',
      async () => {
        const filePath = path.join(tempRootDir, 'late-read.txt');
        await fsp.writeFile(filePath, 'content', 'utf-8');
        let release!: () => void;
        const response = new Promise<void>((resolve) => {
          release = resolve;
        });
        const service = new StandardFileSystemService();
        const producer = service.withReadFile.bind(service);
        let started = false;
        let borrowed: fsp.FileHandle | undefined;
        service.withReadFile = async <T>(
          request: FileReadRequest,
          operation: (source: FileReadSource) => Promise<T>,
        ) =>
          producer(request, async (source) => {
            if (source.kind !== 'descriptor')
              throw new Error('expected descriptor producer');
            borrowed = source.fileHandle;
            const originalRead = source.fileHandle.read.bind(source.fileHandle);
            Object.assign(source.fileHandle, {
              read: async (
                buffer: Buffer,
                offset: number,
                length: number,
                position: number,
              ) => {
                const result = await originalRead(
                  buffer,
                  offset,
                  length,
                  position,
                );
                started = true;
                await response;
                return result;
              },
            });
            return operation(source);
          });
        const boundTool = new ReadFileTool(
          makeConfig({ getFileSystemService: () => service }),
        );
        const recordRead = vi.spyOn(fileReadCache, 'recordRead');
        const controller = new AbortController();
        const running = boundTool
          .build({ file_path: filePath, offset: 0, limit: 20 })
          .execute(controller.signal)
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
        try {
          await vi.waitFor(() => expect(started).toBe(true));
          controller.abort();
          release();
          expect(await running).toEqual({ error: controller.signal.reason });
          expect(recordRead).not.toHaveBeenCalled();
          await expect(borrowed!.stat()).rejects.toMatchObject({
            code: 'EBADF',
          });
        } finally {
          release();
          await running;
        }
      },
    );

    // 【補足】長すぎる行は切り詰められ、表示に (truncated) が付くことを確認する。
    it('should handle text file with lines exceeding maximum length', async () => {
      const longLine = 'a'.repeat(2500); // Exceeds MAX_LINE_LENGTH_TEXT_FILE (2000) （訳: MAX_LINE_LENGTH_TEXT_FILE (2000) を超える）
      const filePath = await put(
        'longlines.txt',
        `Short line\n${longLine}\nAnother short line`,
      );
      const result = await read(filePath);
      expect(result.returnDisplay).toContain(
        'Read lines 1-2 of 3 from longlines.txt (truncated)',
      );
    });

    it('declares its raw size unknown once its own paging capped the body', async () => {
      // （訳）自前のページングは read_file を独自の行数・文字数上限内に収める。スケジューラーは、切り詰め後の本文を測ってそれを
      // 「削減前の元サイズ」と認定してはならない（#13652 R5-1）。
      // 【補足】rawOutputSize = null は「元サイズ不明（ツール側で切り詰めた）」を意味する。切り詰めていなければ undefined のまま。
      // Self-managed paging bounds read_file under its own line/char limits;
      // the scheduler must not measure the capped body and certify it as the
      // pre-reduction raw size (#13652 R5-1).
      const whole = await read(await put('small.txt', 'short file'));
      expect(whole.rawOutputSize).toBeUndefined();

      const capped = await read(await put('big.txt', numberedLines(2000)));
      expect(capped.rawOutputSize).toBeNull();
      expect(capped.truncatedByProducer).toBe(true);
      expect(whole.truncatedByProducer).toBeUndefined();
    });

    // 【補足】画像は「概要テキスト」＋「inlineData（JPEG に変換した画像データ）」の Part 配列で返ることを確認する。
    it('returns image content without tool guidance before the registry is available', async () => {
      const result = await read(await putPng('image.png', 20, 10));
      expect(result.llmContent).toEqual([
        {
          // （訳）このスイートの Config スタブはツールレジストリを公開しないので、zoom_image ツールが使えず、そのヒントは出さない（#12271）。
          // This suite's Config stub exposes no tool registry, so zoom_image is
          // not reachable and the hint is withheld (#12271).
          text: 'Image overview: 20x10; oriented source: 20x10.',
        },
        {
          inlineData: {
            data: expect.any(String),
            mimeType: 'image/jpeg',
            displayName: 'image.png',
          },
        },
      ]);
      expect(result.returnDisplay).toBe('Read image file: image.png');
    });

    // 【補足】PDF 対応モデルでは、ページング未指定（または null）なら PDF をそのまま inlineData として渡すことを確認する。
    it.each([{}, nullPagination])(
      'reads native PDF content with omitted or null pagination (%j)',
      async (pagination) => {
        const pdfHeader = Buffer.from('%PDF-1.4'); // minimal PDF header （訳: 最小限の PDF ヘッダー）
        const pdfPath = await put('document.pdf', pdfHeader);
        const result = await read({ file_path: pdfPath, ...pagination });
        expect(result.llmContent).toEqual({
          inlineData: {
            data: pdfHeader.toString('base64'),
            mimeType: 'application/pdf',
            displayName: 'document.pdf',
          },
        });
        expect(result.returnDisplay).toBe('Read pdf file: document.pdf');
      },
    );

    // 【補足】ビジョンブリッジ（vision bridge）のフォールバックを検証するグループ。
    // テキスト専用モデルでスキャン PDF（テキスト層なし）を読むと、ページを画像にレンダリングし、画像対応モデル（ここでは qwen3-vl-plus）に
    // 文字起こしさせてテキストに置き換える。結果は「信頼できない（untrusted）文字起こし」として明示し、外部への送信（egress）を通知する。
    // 失敗時は画像を残さず、元の PDF エラーに戻す（fail closed: 安全側に倒す）。
    describe('PDF vision bridge fallback', () => {
      // 【補足】入力モダリティが空（テキストのみ）で、既定のビジョンブリッジモデルが設定されたツールを作る。
      const createTextOnlyTool = () =>
        new ReadFileTool(
          makeConfig({
            ...noMediaModalities,
            getModel: () => 'text-only-model',
            getEffectiveInputModalities: () => ({}),
            getDefaultVisionBridgeModel: () => ({
              id: 'qwen3-vl-plus',
              baseUrl: 'https://dashscope.aliyuncs.com/v1',
            }),
          }),
        );

      // （訳）テキスト専用ツールでスキャン PDF の 20〜25 ページを読む。`bridge` を渡すと、成功したブリッジ結果のフィールドを上書きする。
      // 【補足】レンダリングのモックは 20〜23 の 4 ページ分だけ返すので、24〜25 は「残りのページ」として扱われる。
      // Reads pages 20-25 of a scanned PDF with the text-only tool. `bridge`,
      // when given, overrides fields of a successful bridge result.
      async function readCandidate(
        bridge?: Record<string, unknown>,
        signalOverride: AbortSignal = abortSignal,
      ): Promise<ToolResult> {
        if (bridge) {
          visionBridgeMocks.runVisionBridge.mockResolvedValue({
            applied: true,
            status: 'ok',
            convertedCount: 4,
            omittedCount: 0,
            modelId: 'qwen3-vl-plus',
            modelEndpoint: 'dashscope.aliyuncs.com',
            egressOccurred: true,
            ...bridge,
          });
        }
        const pdfPath = await put('scanned.pdf', Buffer.from('%PDF-1.7'));
        return read(
          { file_path: pdfPath, pages: '20-25' },
          createTextOnlyTool(),
          signalOverride,
        );
      }

      // 【補足】returnDisplay がビジョンブリッジ用の通知表示オブジェクトであることを確認して返すヘルパー。
      function bridgeDisplay(result: ToolResult): VisionBridgeNoticeDisplay {
        expect(result.returnDisplay).toMatchObject({
          type: 'vision_bridge_notice',
        });
        return result.returnDisplay as VisionBridgeNoticeDisplay;
      }

      // 【補足】このグループでは常にブリッジを実行し、PDF は 4 ページ分の画像にレンダリングできる状態にしておく。
      beforeEach(() => {
        visionBridgeMocks.shouldRunVisionBridge.mockReturnValue(true);
        pdfMocks.renderPDFPagesToImages.mockResolvedValue({
          success: true,
          images: ['20', '21', '22', '23'].map((data) => ({
            data,
            mimeType: 'image/jpeg',
          })),
          bytesTruncated: false,
        });
      });

      // 【補足】正常系: 画像は結果から取り除かれ文字起こしに置き換わること、ユーザー表示に使ったモデルと送信先が出ること、
      // ブリッジには 4 枚の画像と「どの範囲を描画し、続きはどのページか（確定）」という文脈が渡ることを確認する。
      it('replaces candidate images with an untrusted transcription before returning', async () => {
        const result = await readCandidate({
          parts: [
            {
              text: '[Untrusted transcription]\nPage 20: heading\nPages 24-25 exist but were not transcribed; call read_file on the original PDF with a later page range to continue.',
            },
          ],
        });

        expect(result.error).toBeUndefined();
        const serialized = JSON.stringify(result.llmContent);
        expect(serialized).not.toContain('inlineData');
        expect(serialized).toContain('Untrusted transcription');
        expect(serialized).toContain(
          'Pages 24-25 exist but were not transcribed',
        );
        expect(serialized).not.toContain('pages 24-25 were not included');
        const display = bridgeDisplay(result);
        expect(display.summary).toContain(
          'transcribed PDF pages 20-23; remaining pages 24-25',
        );
        expect(display.notice).toContain('qwen3-vl-plus');
        expect(display.notice).toContain('dashscope.aliyuncs.com');
        expect(visionBridgeMocks.runVisionBridge).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceContext: {
              displayName: 'scanned.pdf',
              renderedRange: { firstPage: 20, lastPage: 23 },
              continuation: {
                certainty: 'known',
                firstPage: 24,
                lastPage: 25,
              },
            },
          }),
        );
        const sentParts = visionBridgeMocks.runVisionBridge.mock.calls[0][0]
          .parts as Array<{ inlineData?: unknown; text?: string }>;
        expect(sentParts).toHaveLength(4);
        expect(sentParts.every((part) => part.inlineData)).toBe(true);
      });

      // 【補足】総ページ数が不明なときは、続きのページを「確実にある」ではなく「あるかもしれない」と表現することを確認する。
      it('does not present unknown continuation pages as certain', async () => {
        pdfMocks.getPDFPageCount.mockResolvedValue(null);
        const result = await readCandidate({
          parts: [{ text: '[Untrusted transcription]\nPage 20: heading' }],
        });

        const display = bridgeDisplay(result);
        expect(display.summary).toContain(
          'additional pages may exist from page 24 through page 25',
        );
        expect(display.summary).not.toContain('remaining pages 24-25');
        expect(visionBridgeMocks.runVisionBridge).toHaveBeenCalledWith(
          expect.objectContaining({
            sourceContext: expect.objectContaining({
              continuation: {
                certainty: 'possible',
                firstPage: 24,
                requestedLastPage: 25,
              },
            }),
          }),
        );
      });

      // 【補足】ブリッジが失敗（リクエスト失敗・空応答・タイムアウト・モデル選択の変化）したら、元の「テキスト抽出不可」エラーに戻し、
      // 画像も入れないことを確認する。ただし外部送信が起きた事実はユーザーに通知する。
      it.each([
        ['request failure', 'the vision model request failed'],
        ['empty response', 'the vision model returned no description'],
        ['timeout', 'timed out after 30000ms'],
        ['model selection changed', 'no image-capable model is available'],
      ])('restores the original PDF error after %s', async (_name, error) => {
        const result = await readCandidate({
          status: 'failed',
          convertedCount: 0,
          error,
        });

        expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.error?.message).toBe('No extractable text layer.');
        expect(result.llmContent).toContain('Cannot extract text from PDF');
        expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
        expect(result.llmContent).not.toContain('Vision bridge');
        const display = bridgeDisplay(result);
        expect(display.summary).toContain(
          'rendered PDF pages 20-23; remaining pages 24-25',
        );
        expect(display.notice).toContain('dashscope.aliyuncs.com');
      });

      // 【補足】成功扱いでも applied: false（適用されなかった）なら使えない結果として元のエラーに戻すことを確認する。
      it('restores the PDF error for an unusable successful bridge result', async () => {
        const result = await readCandidate({ applied: false });

        expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
        expect(bridgeDisplay(result).notice).toContain(
          'dashscope.aliyuncs.com',
        );
      });

      // 【補足】成功した結果に inlineData や fileData（メディア）が残っていたら、文字起こしを破棄してエラーにする（fail closed）ことを確認する。
      // テキスト専用モデルにメディアを渡すとリクエストが失敗するため。
      it.each([
        [
          'inlineData',
          { inlineData: { data: 'unsafe', mimeType: 'application/pdf' } },
        ],
        [
          'fileData',
          {
            fileData: {
              fileUri: 'file:///tmp/unsafe.pdf',
              mimeType: 'application/pdf',
            },
          },
        ],
      ])(
        'fails closed when a successful bridge result still contains %s',
        async (mediaKey, mediaPart) => {
          const result = await readCandidate({ parts: [mediaPart] });

          expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
          expect(result.llmContent).toContain('Cannot extract text from PDF');
          expect(JSON.stringify(result.llmContent)).not.toContain(mediaKey);
          const display = bridgeDisplay(result);
          expect(display.notice).toContain('qwen3-vl-plus');
          expect(display.notice).toContain('dashscope.aliyuncs.com');
          expect(display.notice).toContain('transcription was discarded');
          expect(display.notice).not.toContain('vision model request failed');
        },
      );

      // 【補足】描画したページの一部しか文字起こしされなかった（omittedCount > 0）場合も、不完全な結果は破棄してエラーに戻すことを確認する。
      it('restores the PDF error when the bridge omits a rendered page', async () => {
        const result = await readCandidate({
          parts: [{ text: '[Untrusted transcription]\nPages 20-22' }],
          convertedCount: 3,
          omittedCount: 1,
        });

        expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.llmContent).toContain('Cannot extract text from PDF');
        const notice = () => bridgeDisplay(result).notice;
        expect(notice()).toContain('dashscope.aliyuncs.com');
        expect(notice()).toContain('transcription was discarded');
        expect(notice()).not.toContain('vision model request failed');
        expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
      });

      // 【補足】ブリッジが例外を投げた場合も、元の PDF エラーに戻し「文字起こし前に失敗した」と通知することを確認する。
      it('restores the PDF error when the bridge throws before replacement', async () => {
        visionBridgeMocks.runVisionBridge.mockRejectedValue(
          new Error('network failure'),
        );

        const result = await readCandidate();

        expect(result.error?.type).toBe(ToolErrorType.READ_CONTENT_FAILURE);
        expect(result.error?.message).toBe('No extractable text layer.');
        expect(result.llmContent).toContain('Cannot extract text from PDF');
        expect(JSON.stringify(result.llmContent)).not.toContain('inlineData');
        expect(bridgeDisplay(result).notice).toContain(
          'failed before producing a transcription',
        );
      });

      // 【補足】キャンセルされた場合は、エラーに戻すのではなく中断を呼び出し元に伝える（rejects）ことを確認する。
      it('propagates cancellation instead of restoring a PDF error', async () => {
        const controller = new AbortController();
        visionBridgeMocks.runVisionBridge.mockImplementation(async () => {
          controller.abort();
          return {
            applied: false,
            status: 'skipped',
            convertedCount: 0,
            omittedCount: 0,
            modelId: 'qwen3-vl-plus',
          };
        });

        await expect(
          readCandidate(undefined, controller.signal),
        ).rejects.toThrow(/abort/i);
      });

      // 【補足】普通の画像ファイルは PDF 用のブリッジを通らず、そのまま inline メディアとして残る（後段の共通ブリッジに任せる）ことを確認する。
      it('preserves ordinary images for the shared tool-result bridge', async () => {
        const imagePath = await putPng('image.png', 8, 8);
        const result = await read(imagePath, createTextOnlyTool());

        // （訳）デコード可能な通常の画像は inline メディア（描画した概要画像）を保ち、このビジョンブリッジを通ることはない。
        // An ordinary decodable image keeps its inline media (the rendered
        // overview) and never routes through the vision bridge.
        const parts = result.llmContent as Array<{
          inlineData?: { mimeType?: string };
        }>;
        expect(
          parts.some((part) => part.inlineData?.mimeType === 'image/jpeg'),
        ).toBe(true);
        expect(visionBridgeMocks.runVisionBridge).not.toHaveBeenCalled();
      });
    });

    const svgContent = '<svg><circle cx="50" cy="50" r="40"/></svg>';
    const tempContent = 'This is temporary output content';
    // 【補足】ファイル種別ごとの扱いをまとめて確認する: バイナリはスキップ、SVG はテキストとして読む（1MB 超はスキップ）、空ファイル、
    // プロジェクトの一時ディレクトリのファイル。列は [テスト名, ファイル名, 内容, 期待する llmContent, 期待する returnDisplay]。
    it.each<[string, string, string | Buffer, string, string]>([
      [
        'should handle binary file and skip content',
        'binary.bin',
        Buffer.from([0x00, 0xff, 0x00, 0xff]), // null bytes （訳: NUL バイトを含む）
        'Cannot display content of binary file: binary.bin',
        'Skipped binary file: binary.bin',
      ],
      [
        'should handle SVG file as text',
        'image.svg',
        svgContent,
        svgContent,
        'Read SVG as text: image.svg',
      ],
      [
        'should handle large SVG file',
        'large.svg',
        '<svg>' + 'x'.repeat(1024 * 1024 + 1) + '</svg>', // over 1MB （訳: 1MB 超）
        'Cannot display content of SVG file larger than 1MB: large.svg',
        'Skipped large SVG file (>1MB): large.svg',
      ],
      ['should handle empty file', 'empty.txt', '', '', ''],
      [
        'should successfully read files from project temp directory',
        path.join('.temp', 'temp-output.txt'),
        tempContent,
        tempContent,
        '',
      ],
    ])('%s', async (_title, file, content, llmContent, returnDisplay) => {
      const result = await read(await put(file, content));
      expect(result.llmContent).toBe(llmContent);
      expect(result.returnDisplay).toBe(returnDisplay);
    });

    // 【補足】ノートブックは検証エラーの「Retry with」で示されたパラメータで読み直せること、整形されたテキストとして返り、全文読了として記録されることを確認する。
    it('should handle Jupyter notebook file', async () => {
      const nbPath = await put(
        'test.ipynb',
        notebookJson([codeCell('print("hello")', 1, 'hello\n')]),
      );
      const error = tool.validateToolParams({
        file_path: nbPath,
        offset: 0,
        limit: 0,
      });
      expect(error).toContain('Retry with: ');
      const params: ReadFileToolParams = JSON.parse(
        error!.split('Retry with: ')[1],
      );

      const result = await read(params);
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('Jupyter Notebook');
      expect(result.llmContent).toContain('print("hello")');
      expect(result.llmContent).toContain('hello');
      expect(result.returnDisplay).toBe('Read notebook: test.ipynb');
      expect(cachedEntry(nbPath).lastReadWasFull).toBe(true);
    });

    // 【補足】巨大なノートブックはセル単位で切り詰められ、その場合は「全文読了ではない」と記録することを確認する（その後の notebook_edit を防ぐため）。
    it('records truncated notebook reads as not full', async () => {
      const cells = Array.from({ length: 200 }, (_, i) =>
        codeCell('x = ' + 'a'.repeat(600) + '\n', i + 1, 'result '.repeat(100)),
      );
      const nbPath = await put('large.ipynb', notebookJson(cells));

      const result = await read(nbPath);
      expect(typeof result.llmContent).toBe('string');
      expect(result.llmContent).toContain('remaining cells truncated');
      expect(result.llmContent).not.toContain('Showing lines');

      const entry = cachedEntry(nbPath);
      expect(entry.lastReadWasFull).toBe(false);
      expect(entry.lastReadCacheable).toBe(false);
    });

    // 【補足】pages パラメータの検証: 不正な書式、20 ページを超える範囲、終端なしの範囲（3-）を拒否することを確認する。
    it.each([
      [
        'should reject invalid pages parameter',
        'abc',
        'Invalid pages parameter',
      ],
      [
        'should reject pages range exceeding 20',
        '1-25',
        'Pages range exceeds maximum of 20',
      ],
      ['should reject open-ended pages range', '3-', 'Open-ended page ranges'],
    ])('%s', (_title, pages, error) => {
      expect(() => tool.build({ file_path: '/tmp/test.pdf', pages })).toThrow(
        error,
      );
    });

    it('should accept valid pages parameter', () => {
      expect(() =>
        tool.build({ file_path: inRoot('test.pdf'), pages: '1-5' }),
      ).not.toThrow();
    });

    it('should treat empty pages parameter as unset', () => {
      const invocation = tool.build({
        file_path: inRoot('test.txt'),
        pages: '',
      });
      expect(invocation.params.pages).toBeUndefined();
    });

    // 【補足】offset は 0 始まり（offset 5 = 6 行目から）、limit は行数であることを確認する。
    it('should support offset and limit for text files', async () => {
      const filePath = await put('paginated.txt', numberedLines(20, 'Line'));

      const result = await read({
        file_path: filePath,
        offset: 5, // Start from line 6 （訳: 6 行目から開始）
        limit: 3,
        pages: null,
      });
      expect(result.llmContent).toContain(
        'Showing lines 6-8 of 20 total lines',
      );
      expect(result.llmContent).toContain('Line 6');
      expect(result.llmContent).toContain('Line 7');
      expect(result.llmContent).toContain('Line 8');
      expect(result.returnDisplay).toBe(
        'Read lines 6-8 of 20 from paginated.txt',
      );
    });

    // 【補足】OS の一時ディレクトリにあるファイルも読めることを確認する（PR レビュー用のコンテキストファイルなどで使われる）。
    it('should read OS temp files after the invocation is executed', async () => {
      const osTempFile = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'read-file-test-'),
      );
      const tempFileContent = '## PR #123\nFix encoding issues';
      const tempFilePath = await put(
        path.join(osTempFile, 'pr-review-context.md'),
        tempFileContent,
      );

      try {
        expect((await read(tempFilePath)).llmContent).toBe(tempFileContent);
      } finally {
        await fsp.rm(osTempFile, { recursive: true, force: true });
      }
    });

    // 【補足】FileReadCache による重複読み取りの抑制を検証するグループ。
    // 同じファイルを変更なしで再度全文読むと、内容の代わりに「前回から変わっていない」というプレースホルダーを返し、
    // コンテキスト（トークン）の無駄を省く。ただし前回の内容が会話履歴から消えている場合などは、再び本文を返す必要がある。
    describe('with FileReadCache', () => {
      const PLACEHOLDER = /unchanged since it was last read/;

      // 【補足】null のページングは全文読み取り扱いなので、2 回目は「無駄な呼び出し」として案内されることを確認する。
      it('treats null pagination as a full text read for caching', async () => {
        const filePath = await put('nullable.txt', 'first\nsecond\nthird');
        const result = await read({ file_path: filePath, ...nullPagination });
        expect(result.llmContent).toBe('first\nsecond\nthird');
        expect((await read(filePath)).llmContent).toContain('Wasted call');
      });

      // 【補足】テキスト専用モデルでページ指定なしに大きな PDF を読むと、短いエラーで pages の使用を促すことを確認する。
      it('returns a short error when a text-only model reads a large PDF without pages', async () => {
        const pdfPath = await put('large.pdf', Buffer.alloc(2 * 1024 * 1024));
        const textOnlyTool = new ReadFileTool(makeConfig(noMediaModalities));

        const result = await read(pdfPath, textOnlyTool);

        expect(result.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
        expect(String(result.llmContent).length).toBeLessThan(1000);
        expect(result.llmContent).toContain('has 31 pages');
        expect(result.llmContent).toContain("Use the 'pages' parameter");
      });

      // 【補足】code mode（プログラムからのネストした呼び出し）での読み取りは、結果は正しく返すが、その内容が会話履歴に載ったとは記録しない
      // （readResidentInHistory: false）。そのため直後の通常読み取りは本文を返し、さらにその次でプレースホルダーになることを確認する。
      it('keeps nested reads usable without claiming their bytes reached history', async () => {
        const filePath = await put('program-input.txt', 'program input');
        await read(filePath);
        for (let i = 0; i < 2; i++) {
          const result = await runWithToolCallSource(
            { kind: 'code_mode' },
            () => read(filePath),
          );
          expect(result.llmContent).toBe('program input');
        }
        const entry = cachedEntry(filePath);
        expect(entry.lastReadWasFull).toBe(true);
        expect(entry.lastReadCacheable).toBe(true);
        expect(entry.readResidentInHistory).toBe(false);
        expect((await read(filePath)).llmContent).toBe('program input');
        expect((await read(filePath)).llmContent).toMatch(/unchanged since/);
      });

      // 【補足】2 回目の全文読み取りでプレースホルダーを返し、本文は含めないことを確認する。
      it('returns the file_unchanged placeholder on a second full Read of an unchanged text file', async () => {
        const filePath = await put('note.txt', 'hello world');

        const first = await read(filePath);
        expect(first.llmContent).toBe('hello world');

        const second = await read(filePath);
        expect(typeof second.llmContent).toBe('string');
        expect(second.llmContent).toMatch(PLACEHOLDER);
        expect(second.llmContent).toContain(
          're-read with a different offset/limit',
        );
        // （訳）プレースホルダーは元の内容を繰り返してはならない。
        // Placeholder must not echo the original content.
        expect(second.llmContent).not.toContain('hello world');
        expect(second.returnDisplay).toMatch(/^Unchanged: /);
      });

      // 【補足】マイクロコンパクション（古いツール出力を履歴から間引く処理）で前回の本文が消えた後は、プレースホルダーではなく本文を再送することを確認する（#4239）。
      it('re-emits bytes (no placeholder) after the read was evicted from history by microcompaction (issue #4239)', async () => {
        const filePath = await put('evicted.txt', 'hello world');

        const first = await read(filePath);
        expect(first.llmContent).toBe('hello world');

        // Idle microcompaction blanked this read's output, so the bytes are no
        // longer quotable from history: re-emit them, never a placeholder.
        // （訳）アイドル時のマイクロコンパクションがこの読み取りの出力を空にしたので、本文はもう履歴から参照できない。
        // プレースホルダーではなく必ず本文を再送する。
        fileReadCache.markReadEvictedFromHistory(fs.statSync(filePath));
        const second = await read(filePath);
        expect(second.llmContent).toBe('hello world');
        expect(second.llmContent).not.toMatch(/unchanged since/);

        // （訳）そして再読み取りによって高速経路（プレースホルダー返却）が再び有効になる（本文が履歴に戻ったため）。
        // And a re-read re-arms the fast-path (bytes are back in history).
        expect((await read(filePath)).llmContent).toMatch(PLACEHOLDER);
      });

      // 【補足】追い出し（eviction）後に部分読み取りをしても、プレースホルダーは再有効化されないことを確認する（Codex のレビュー指摘 P2）。
      it('a partial read after eviction does NOT re-arm the placeholder (Codex P2)', async () => {
        const filePath = await put(
          'evicted-partial.txt',
          'line1\nline2\nline3\n',
        );

        await read(filePath);
        fileReadCache.markReadEvictedFromHistory(fs.statSync(filePath));

        // （訳）範囲指定の読み取りでは一部分しか履歴に載らないので、その後の全文読み取りはやはり本文を再送しなければならない。
        // A ranged read leaves only a slice resident, so a follow-up full
        // Read must STILL re-emit real bytes.
        const partial = await read({ file_path: filePath, limit: 1 });
        expect(partial.llmContent).not.toMatch(/unchanged since/);
        const full = await read(filePath);
        expect(full.llmContent).toContain('line3');
        expect(full.llmContent).not.toMatch(/unchanged since/);
      });

      // 【補足】外部でファイルが変更されたら（mtime が変わる）、プレースホルダーではなく新しい内容を返すことを確認する。
      it('serves a fresh full Read after an external modification (stale)', async () => {
        const filePath = await put('mut.txt', 'one');
        await read(filePath);

        // （訳）短時間の連続書き込みで同じ秒を共有してしまう低精度のファイルシステム対策として、mtime を十分未来にずらす。
        // Bump mtime well into the future to defeat low-precision filesystems
        // that share the second across rapid writes.
        await put(filePath, 'two');
        const future = new Date(Date.now() + 60_000);
        await fsp.utimes(filePath, future, future);

        expect((await read(filePath)).llmContent).toBe('two');
      });

      it('forces a full Read after recordWrite even if mtime/size still match', async () => {
        // 日本語
        // Edit / Write の後の次の Read は、書き込み前の内容に対するプレースホルダーではなく、書き込み後の本文を見せなければならない。
        // stat が一致していても（何も変えない Edit、mtime の丸め）、lastReadAt < lastWriteAt という条件でこれを強制する。
        // The next Read after Edit / Write must show post-write bytes, not a
        // placeholder for the pre-write content. lastReadAt < lastWriteAt
        // enforces this even when stats match (no-op Edit, coalesced mtime).
        const filePath = await put('edited.txt', 'before');
        await read(filePath);

        fileReadCache.recordWrite(filePath, fs.statSync(filePath));

        const after = await read(filePath);
        expect(after.llmContent).toBe('before');
        expect(after.llmContent).not.toMatch(/unchanged since/);
      });

      // 【補足】全文読み取り後に範囲指定で読むと、記録された「見え方（view）」と違うので本文を返すことを確認する。
      it('re-emits when the ranged view differs from the recorded one', async () => {
        const filePath = await put('multi.txt', 'a\nb\nc\nd\ne');
        await read(filePath);

        const ranged = await read({ file_path: filePath, offset: 1, limit: 2 });
        expect(typeof ranged.llmContent).toBe('string');
        expect(ranged.llmContent).not.toMatch(/unchanged since/);
        expect(ranged.llmContent).toContain('b');
      });

      it('does not arm the placeholder if the first Read was truncated', async () => {
        // （訳）切り詰められた読み取りは、offset/limit なしでもファイル全体を見せていない。そのため引数なしの再読み取りでは
        // 「既に見たファイル」と主張せず、表示範囲を再送しなければならない。700 行はモック Config の 500 行上限を超える
        // （行数上限・文字数上限のどちらが先に効いてもよい）。
        // A truncated read has not shown the full file even without
        // offset/limit, so a no-args re-Read must re-emit the window rather
        // than claim "you've already seen this file". 700 lines exceed the
        // mock Config's 500-line cap; the line or character cap may fire.
        const filePath = await put('long.txt', numberedLines(700));

        const first = await read(filePath);
        expect(typeof first.llmContent).toBe('string');
        expect(first.returnDisplay).toMatch(/Read lines .* of 700/);

        const second = await read(filePath);
        expect(typeof second.llmContent).toBe('string');
        expect(second.llmContent).not.toMatch(/unchanged since/);
        expect(second.returnDisplay).toMatch(/Read lines .* of 700/);
      });

      it('does not arm the placeholder if the first Read was ranged', async () => {
        // （訳）範囲指定の最初の読み取りでは lastReadWasFull = false となり、モデルがファイル全体を見たとキャッシュは証明できない。
        // そのため通常の処理をすべて実行する。
        // A sliced first Read leaves lastReadWasFull = false, so the cache
        // cannot prove the model saw the whole file: run the full pipeline.
        const filePath = await put('big.txt', 'a\nb\nc\nd\ne');

        await read({ file_path: filePath, offset: 0, limit: 2 });
        const followUp = await read(filePath);
        expect(typeof followUp.llmContent).toBe('string');
        expect(followUp.llmContent).not.toMatch(/unchanged since/);
        expect(followUp.llmContent).toContain('e');
      });

      // 【補足】ここから数件は、範囲指定読み取りの重複抑制: 同じファイル・同じ offset/limit の再読み取りならプレースホルダー、
      // offset か limit が違えば本文を返すことを確認する。
      it('returns the placeholder on a repeat ranged Read of an unchanged file', async () => {
        const filePath = await put(
          'ranged-dedup.txt',
          numberedLines(20, 'Line'),
        );

        const first = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(first.llmContent).toContain('Line 6');

        const second = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(second.llmContent).toMatch(PLACEHOLDER);
        expect(second.llmContent).not.toContain('Line 6');
      });

      // The omitted parameter is the point: these pin the fast-path's
      // `offset ?? 0` / `limit ?? undefined` normalizations.
      // 日本語
      // 省略されたパラメータこそが検証のポイント。高速経路の `offset ?? 0` / `limit ?? undefined` という正規化を固定する（退行防止）。
      it('returns the placeholder on a repeat offset-only ranged Read', async () => {
        const filePath = await put(
          'ranged-open.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, offset: 5 });
        const repeat = await read({ file_path: filePath, offset: 5 });
        expect(repeat.llmContent).toMatch(PLACEHOLDER);
      });

      it('returns the placeholder on a repeat limit-only ranged Read', async () => {
        const filePath = await put(
          'ranged-limit.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, limit: 3 });
        const repeat = await read({ file_path: filePath, limit: 3 });
        expect(repeat.llmContent).toMatch(PLACEHOLDER);
      });

      it('serves content when the ranged request differs from the recorded view', async () => {
        const filePath = await put(
          'ranged-other.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, offset: 5, limit: 3 });
        const other = await read({ file_path: filePath, offset: 5, limit: 4 });
        expect(other.llmContent).not.toMatch(PLACEHOLDER);
        expect(other.llmContent).toContain('Line 9');
      });

      it('serves content when only the offset differs from the recorded view', async () => {
        const filePath = await put(
          'ranged-offset.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, offset: 5, limit: 3 });
        const shifted = await read({
          file_path: filePath,
          offset: 10,
          limit: 3,
        });
        expect(shifted.llmContent).not.toMatch(PLACEHOLDER);
        expect(shifted.llmContent).toContain('Line 11');
      });

      it('does not treat a truncated no-args Read as a recorded {offset: 0} view', async () => {
        // （訳）700 行はモック Config の上限を超えるので、引数なしの Read は切り詰められ、全文読み取りとしての記録は有効にならない。
        // 明示的な {offset: 0} 指定は別のリクエスト形状なので、（プレースホルダーの文書化された回避手段として）本文を返さなければならず、
        // プレースホルダーを返してはならない。
        // 700 lines exceed the mock Config's caps, so the no-args Read is
        // truncated and never arms the full-read half. The explicit
        // {offset: 0} request is a different request shape: it must serve
        // content (the placeholder's documented escape), not quote back.
        const filePath = await put('long-noargs.txt', numberedLines(700));

        await read(filePath);
        expect(cachedEntry(filePath).lastReadRange).toBeUndefined();
        const explicit = await read({ file_path: filePath, offset: 0 });
        expect(explicit.llmContent).not.toMatch(PLACEHOLDER);
        expect(explicit.returnDisplay).toMatch(/Read lines .* of 700/);
      });

      it('dedups a repeat ranged Read even when the cap truncated its view', async () => {
        // （訳）明示的な limit は行数上限を回避するが、2500 文字の上限は依然として本文を切る。切り詰めた表示は Config ごとに決定的なので、
        // 繰り返しの読み取りが返すものと完全に同じ内容をモデルは既に持っている。だから重複抑制してよい。
        // An explicit limit bypasses the line cap; the 2500-char cap still
        // cuts the body. The truncated view is deterministic per Config, so
        // the model already holds exactly what a repeat would return.
        const filePath = await put('ranged-long.txt', numberedLines(700));

        const first = await read({
          file_path: filePath,
          offset: 0,
          limit: 700,
        });
        expect(first.returnDisplay).toMatch(/\(truncated\)/);
        const repeat = await read({
          file_path: filePath,
          offset: 0,
          limit: 700,
        });
        expect(repeat.llmContent).toMatch(PLACEHOLDER);
      });

      // 【補足】ファイル末尾（EOF）より先を範囲指定して中身が無かった場合は、重複抑制しない（毎回「全 20 行」と案内する）ことを確認する。
      it('does not dedup a ranged Read past EOF that produced no content', async () => {
        const filePath = await put('past-eof.txt', numberedLines(20));

        for (let i = 0; i < 2; i++) {
          const result = await read({
            file_path: filePath,
            offset: 1000,
            limit: 3,
          });
          expect(result.llmContent).toMatch(/of 20 total lines/);
          expect(result.llmContent).not.toMatch(PLACEHOLDER);
        }
      });

      // 【補足】範囲指定のプレースホルダーを抜けるには offset/limit を変えるしかない（同じ指定を繰り返す限りプレースホルダー）ことを確認する。
      it('escapes a ranged placeholder only via a different offset/limit', async () => {
        const filePath = await put('ranged-escape.txt', numberedLines(20));

        await read({ file_path: filePath, offset: 5, limit: 3 });
        const placeholder = await read({
          file_path: filePath,
          offset: 5,
          limit: 3,
        });
        expect(placeholder.llmContent).toMatch(/different offset\/limit/);
        expect(
          (await read({ file_path: filePath, offset: 5, limit: 3 })).llmContent,
        ).toMatch(PLACEHOLDER);
        expect(
          (await read({ file_path: filePath, offset: 5, limit: 4 })).llmContent,
        ).not.toMatch(PLACEHOLDER);
      });

      // 【補足】記録される「見え方」は読み取りのたびに上書きされるので、全文読み取りの後の範囲読み取りは一度本文を返し、その次から重複抑制されることを確認する。
      it('overwrites the view per Read so a ranged Read after a full Read re-emits once before deduping again', async () => {
        const filePath = await put(
          'ranged-full.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, offset: 5, limit: 3 });
        await read(filePath);
        // （訳）全文の Read が記録された見え方を置き換えたので、この範囲指定の Read はプレースホルダーを返さず、その範囲を再送（して再記録）する。
        // The full Read replaced the recorded view, so this ranged Read
        // re-emits its slice (and re-records it) instead of quoting back.
        const repeat = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(repeat.llmContent).toContain('Line 6');
        const fourth = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(fourth.llmContent).toMatch(PLACEHOLDER);
      });

      // 【補足】範囲指定の読み取りも、履歴から追い出された後は本文を再送することを確認する。
      it('re-emits bytes (no placeholder) after a ranged Read was evicted from history', async () => {
        const filePath = await put(
          'evicted-range.txt',
          numberedLines(20, 'Line'),
        );

        await read({ file_path: filePath, offset: 5, limit: 3 });
        fileReadCache.markReadEvictedFromHistory(fs.statSync(filePath));

        const repeat = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(repeat.llmContent).not.toMatch(/unchanged since/);
        expect(repeat.llmContent).toContain('Line 6');

        // （訳）そして再読み取りで範囲指定の高速経路が再び有効になる（その範囲が履歴に戻ったため）。
        // And a re-read re-arms the ranged fast-path (slice back in history).
        const again = await read({ file_path: filePath, offset: 5, limit: 3 });
        expect(again.llmContent).toMatch(PLACEHOLDER);
      });

      // 【補足】バイナリファイルではプレースホルダーを使わない（毎回同じ「表示できない」メッセージ）ことを確認する。
      it('does not return the placeholder for binary files', async () => {
        const binPath = await put(
          'blob.bin',
          Buffer.from([0x00, 0xff, 0x00, 0xff]),
        );
        const first = await read(binPath);
        expect(typeof first.llmContent).toBe('string');
        expect(first.llmContent).toMatch(/Cannot display content of binary/);

        const second = await read(binPath);
        expect(second.llmContent).not.toMatch(/unchanged since/);
        expect(second.llmContent).toMatch(/Cannot display content of binary/);
      });

      // 【補足】自動メモリー（auto-memory。エージェントが自動で書き残すメモファイル）の読み取りも、編集の事前読了チェックに通るよう記録されることを確認する。
      it('records an auto-memory read in the cache so a follow-up Edit can pass enforcement', async () => {
        // 日本語
        // 自動メモリーファイルは file_unchanged の高速経路をスキップする（読み取りごとの鮮度を示す `<system-reminder>` を毎回出す必要がある）が、
        // 記録はしなければならない。さもないと Edit / WriteFile の事前読了チェックが、モデルが今読んだばかりのファイルを拒否してしまう。
        // QWEN_CODE_MEMORY_LOCAL=1 にするとファイルは .qwen/<auto-memory>/ 配下に置かれる。
        // Auto-memory files skip the file_unchanged fast-path (their
        // per-read freshness `<system-reminder>` must be re-emitted) but MUST
        // still be recorded, or prior-read enforcement on Edit / WriteFile
        // refuses a file the model just read. QWEN_CODE_MEMORY_LOCAL=1 puts
        // the file under .qwen/<auto-memory>/.
        vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1'); // restored in afterEach （訳: afterEach で元に戻す）
        // 【補足】await import(...) は動的 import。環境変数を設定した後にモジュールを読み込み、パスのキャッシュもクリアしている。
        const { getAutoMemoryRoot, clearAutoMemoryRootCache } = await import(
          '../memory/paths.js'
        );
        clearAutoMemoryRootCache();
        const memFile = await put(
          path.join(getAutoMemoryRoot(tempRootDir), 'AGENTS.md'),
          '# memory',
        );

        const result = await read(memFile);
        expect(typeof result.llmContent).toBe('string');
        expect(result.llmContent).not.toMatch(/unchanged since/);
        // （訳）事前読了チェックには fresh + lastReadAt + full + cacheable が必要。`fresh` だけを確認すると、自動メモリーの読み取りを
        // 部分的/キャッシュ不可として記録してしまう退行を見逃し、以後のすべての Edit が拒否される。
        // Enforcement needs fresh + lastReadAt + full + cacheable: checking
        // only `fresh` would miss a regression recording auto-memory reads
        // as partial/non-cacheable, which would reject every later Edit.
        const entry = cachedEntry(memFile);
        expect(entry.lastReadAt).toBeDefined();
        expect(entry.lastReadWasFull).toBe(true);
        expect(entry.lastReadCacheable).toBe(true);
      });

      it('records SVG-as-text reads with cacheable=true so a follow-up Edit passes enforcement', async () => {
        // （訳）修正前は fileUtils.ts の SVG 分岐が `originalLineCount` を省いていたため `cacheable` が false になり、
        // EditTool の事前読了チェックが SVG を「テキスト以外のペイロード」とみなしてその場での編集を拒否していた。
        // 全文かつキャッシュ可能な読み取りとして記録しなければならない。
        // Pre-fix the SVG branch in fileUtils.ts omitted `originalLineCount`,
        // collapsing `cacheable` to false, so EditTool's prior-read
        // enforcement took the SVG for a "non-text payload" and rejected
        // an in-place edit. It must record a full, cacheable read.
        const svgPath = await put(
          'icon.svg',
          '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
        );

        const result = await read(svgPath);
        expect(typeof result.llmContent).toBe('string');
        expect(result.returnDisplay).toMatch(/^Read SVG as text:/);

        const entry = cachedEntry(svgPath);
        expect(entry.lastReadAt).toBeDefined();
        expect(entry.lastReadWasFull).toBe(true);
        expect(entry.lastReadCacheable).toBe(true);
      });

      it('records partial text reads with lastReadCacheable=true so a follow-up Edit passes enforcement (issue #3964)', async () => {
        // （訳）修正前は `cacheable` が `string && originalLineCount && !isTruncated` だった。offset/limit 指定の読み取りでは
        // isTruncated が立つのでキャッシュ不可として記録され、priorReadEnforcement.ts が次の Edit を
        // 「binary / image / audio / video / PDF / notebook のペイロード」という誤解を招くエラーで拒否していた。
        // 現在、切り詰めの有無は `lastReadWasFull` だけで表す。
        // Pre-fix `cacheable` was `string && originalLineCount &&
        // !isTruncated`; an offset/limit read sets isTruncated, so it was
        // recorded non-cacheable and priorReadEnforcement.ts rejected the
        // next Edit with the misleading "binary / image / audio / video /
        // PDF / notebook payload" error. Truncation now lives only on
        // `lastReadWasFull`.
        const filePath = await put('partial.kt', numberedLines(50));

        await read({ file_path: filePath, offset: 10, limit: 5 });

        const entry = cachedEntry(filePath);
        expect(entry.lastReadAt).toBeDefined();
        expect(entry.lastReadWasFull).toBe(false); // ranged: not every byte （訳: 範囲指定なので全バイトではない）
        expect(entry.lastReadCacheable).toBe(true); // but text: Edit accepts （訳: ただしテキストなので Edit は受け付ける）
      });

      it('records truncated full reads with lastReadCacheable=true (issue #3964)', async () => {
        // （訳）#3964 のもう一方のケース: モック Config の 500 行上限を超えるファイルを引数なしで Read する。
        // 修正前は切り詰めで `cacheable` が false になっていた（Edit で「バイナリのペイロード」扱い）。今は `lastReadWasFull` だけが false になる。
        // The other arm of #3964: a no-args Read of a file over the mock
        // Config's 500-line cap. Pre-fix truncation collapsed `cacheable` to
        // false ("binary payload" on Edit); now only `lastReadWasFull` is.
        const filePath = await put('long.cpp', numberedLines(700));

        const result = await read(filePath);
        expect(result.returnDisplay).toMatch(/Read lines .* of 700/);

        const entry = cachedEntry(filePath);
        expect(entry.lastReadWasFull).toBe(false); // model saw only the head （訳: モデルは先頭部分しか見ていない）
        expect(entry.lastReadCacheable).toBe(true);
      });

      it('reads source-code files with binary-looking content as text (encrypted FS, issue #3964)', async () => {
        // （訳）Frank-Shaw-FS: Windows の暗号化 / DRM ファイルシステムでは、`fs.open()` のランダムアクセス読み取りが暗号化されたバイト列を見るため、
        // 4KB の `isBinaryFile` サンプル判定が `.cpp` ソースをバイナリと誤判定していた。detectFileType は既知のテキスト拡張子なら
        // サンプル判定をスキップする。それが `processSingleFileContent` まで届き、テキストとしてキャッシュ可能な読み取りが記録されることを確認する。
        // 本物の暗号化ボリュームはここでは用意できないので、普通の `.cpp` テキストで代用する（isBinaryFile のモックは使わない）。
        // Frank-Shaw-FS: on Windows encrypted / DRM file systems `fs.open()`
        // random-access reads see encrypted bytes, so the 4 KB `isBinaryFile`
        // sample misclassified `.cpp` sources as binary. detectFileType's
        // extension override skips the sample for known text extensions;
        // check it reaches `processSingleFileContent` and records a
        // text-cacheable read. A real encrypted volume is impractical here,
        // so plain `.cpp` text stands in (no isBinaryFile mocking in scope).
        const filePath = await put(
          'src.cpp',
          '#include <iostream>\nint main() {}\n',
        );

        const result = await read(filePath);
        expect(typeof result.llmContent).toBe('string');
        expect(result.llmContent).toContain('#include');

        expect(cachedEntry(filePath).lastReadCacheable).toBe(true);
      });

      // 【補足】画像ファイルではプレースホルダー（文字列）を返さず、常に Part 配列を返すことを確認する。
      it('does not return the placeholder for image files', async () => {
        const imagePath = await putPng('pic.png', 8, 8);

        const first = await read(imagePath);
        // （訳）画像は文字列ではなく Part を返す。
        // Image returns Parts, not a string.
        expect(typeof first.llmContent).not.toBe('string');

        const second = await read(imagePath);
        // （訳）Part のままでなければならない。文字列のプレースホルダーに置き換えてはならない。
        // Must remain Parts — never collapsed to a string placeholder.
        expect(typeof second.llmContent).not.toBe('string');
      });

      it('completely bypasses the cache when getFileReadCacheDisabled() is true', async () => {
        // （訳）キャッシュが無効なら、2 回の全文 Read はどちらも本文を返し、キャッシュは空のままになる。
        // そのため（後続の変更で追加された）事前読了チェックが記録済みエントリーに引っかかることはない。
        // With the cache disabled, two full Reads both return the content,
        // and the cache stays empty so prior-read enforcement (added in a
        // follow-up) cannot trip on a recorded entry.
        const isolatedCache = new FileReadCache();
        const disabledTool = new ReadFileTool(
          makeConfig({
            getFileReadCache: () => isolatedCache,
            getFileReadCacheDisabled: () => true,
          }),
        );

        const filePath = await put('bypass.txt', 'plain text');

        const first = await read(filePath, disabledTool);
        const second = await read(filePath, disabledTool);

        expect(first.llmContent).toBe('plain text');
        expect(second.llmContent).toBe('plain text');
        expect(second.llmContent).not.toMatch(/unchanged since/);
        expect(isolatedCache.size()).toBe(0);
      });
    });

    // 【補足】.qwenignore（および .agentignore / .aiignore / 設定したカスタム無視ファイル）で除外されたファイルは、
    // build 時点で読み取りを拒否することを確認するグループ。機密ファイルを LLM に送らないための仕組み。
    describe('with .qwenignore', () => {
      beforeEach(async () => {
        await put('.qwenignore', ['foo.*', 'ignored/'].join('\n'));
      });

      it.each([
        [
          'should throw error if path is ignored by a .qwenignore pattern',
          'foo.bar',
        ],
        [
          'should throw error if file is in an ignored directory',
          path.join('ignored', 'file.txt'),
        ],
      ])('%s', async (_title, file) => {
        const ignoredFilePath = await put(file, 'content');
        const expectedError = `File path '${ignoredFilePath}' is ignored by .qwenignore pattern(s).`;
        expect(() => tool.build({ file_path: ignoredFilePath })).toThrow(
          expectedError,
        );
      });

      it('should throw error if path is ignored by .agentignore or .aiignore', async () => {
        await put('.agentignore', 'agent-secret.txt\n');
        await put('.aiignore', 'ai-secret.txt\n');
        const agentIgnoredFilePath = await put('agent-secret.txt', 'content');
        const aiIgnoredFilePath = await put('ai-secret.txt', 'content');

        expect(() => tool.build({ file_path: agentIgnoredFilePath })).toThrow(
          /\.agentignore/,
        );
        expect(() => tool.build({ file_path: aiIgnoredFilePath })).toThrow(
          /\.aiignore/,
        );
      });

      it('should throw error using configured custom ignore file display', async () => {
        await put('.cursorignore', 'cursor-secret.txt\n');
        const customTool = new ReadFileTool(
          makeConfig({
            getFileService: () =>
              new FileDiscoveryService(tempRootDir, ['.cursorignore']),
          }),
        );
        const ignoredFilePath = await put('cursor-secret.txt', 'content');

        expect(() => customTool.build({ file_path: ignoredFilePath })).toThrow(
          /\.cursorignore/,
        );
      });

      it('should allow reading non-ignored files', async () => {
        const allowedFilePath = await put('allowed.txt', 'content');
        const invocation = tool.build({ file_path: allowedFilePath });
        expect(typeof invocation).not.toBe('string');
      });
    });
  });
});
