/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  parsePDFPageRange,
  isPdftotextAvailable,
  getPDFPageCount,
  extractPDFText,
  resetPdftotextCache,
  shouldRequirePDFPageRange,
  estimatePDFTextOutputTokens,
  buildLargePDFGuidance,
  buildPDFTextTooLargeGuidance,
  renderPDFPagesToImages,
  resetPdftoppmCache,
  PDF_RENDER_UNAVAILABLE_MESSAGE,
} from './pdf.js';

// 【補足】このファイルの役割: pdf.ts（Poppler の外部コマンド pdfinfo / pdftotext / pdftoppm を呼んで
// PDF のページ数取得・テキスト抽出・ページ画像化を行うユーティリティ）の単体テスト。
// 本番では utils/fileUtils.ts（read_file ツールでの PDF 読み込み）や tools/web-fetch.ts から使われる。
// 外部コマンドは実行せず、execFile をモックしてコールバックに渡す (err, stdout, stderr) を自由に決める。
// 検証の柱:
//   1. 中断（AbortSignal）時に子プロセスの close まで待ち、一時ディレクトリを片付けてから終わること
//   2. 大きな PDF に対する予算ポリシー（ページ範囲の要求、トークン見積もり、モデル向け案内文）
//   3. ページ範囲文字列（'1-5' など）の厳密なパース
//   4. コマンドの存在確認のキャッシュ、各種エラー（パスワード付き・破損・タイムアウト・出力過大）の分類
//   5. 画像化の結果サイズ上限と切り詰め
// 本物の Poppler を使う結合テストは pdf.poppler.test.ts にある。

// 【補足】以下のモック群:
//   - child_process.execFile: コマンド実行の結果を各テストで差し込む
//   - os.tmpdir / fs.promises.mkdtemp: 一時ディレクトリを固定パス '/tmp/pdf-render-test' にする
//   - readdir / readFile / rm / open / lstat: 画像化の出力ファイル一覧や中身、後片付けを観測・制御する
//   - pdf-command.js の execPDFCommandFromHandle: ファイルハンドル経由の実行経路を差し替える
//   - inline-media.js の readFileWithinBase64Limit: サイズ上限付きの読み込みを差し替える
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, tmpdir: vi.fn(() => '/tmp') };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: vi.fn(async () => '/tmp/pdf-render-test'),
    readdir: vi.fn(),
    readFile: vi.fn(),
    rm: vi.fn(async () => undefined),
    open: vi.fn(),
    lstat: vi.fn(),
  };
});

vi.mock('./pdf-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pdf-command.js')>();
  return {
    ...actual,
    execPDFCommandFromHandle: vi.fn(),
  };
});

import { execFile } from 'node:child_process';
import { readFileWithinBase64Limit } from './inline-media.js';

vi.mock('./inline-media.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./inline-media.js')>();
  return { ...actual, readFileWithinBase64Limit: vi.fn() };
});
import type { FileHandle } from 'node:fs/promises';
import { lstat, open, readdir, readFile, rm } from 'node:fs/promises';
import { execPDFCommandFromHandle } from './pdf-command.js';
const mockExecFile = vi.mocked(execFile);
const mockReaddir = vi.mocked(readdir);
const mockReadFile = vi.mocked(readFile);

// 【補足】execFile のコールバックの型。Node の execFile は (コマンド, 引数, オプション, コールバック) で呼ばれる。
type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

const errorWith = (message: string, fields: Record<string, unknown>) =>
  Object.assign(new Error(message), fields);

/** Queues one execFile outcome: its callback receives (err, stdout, stderr). （execFile の結果を 1 回分キューに積む: コールバックは (err, stdout, stderr) を受け取る） */
function queueExec(err: Error | null, stdout = '', stderr = '') {
  mockExecFile.mockImplementationOnce(
    (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      (cb as ExecCallback)(err, stdout, stderr);
      return {} as ReturnType<typeof execFile>;
    },
  );
}

/** A non-zero `code` fails the call with that numeric exit code. （0 以外の `code` を指定すると、その終了コードで失敗した扱いになる） */
function mockExecResult({ stdout = '', stderr = '', code = 0 } = {}) {
  const err = code !== 0 ? errorWith('command failed', { code }) : null;
  queueExec(err, stdout, stderr);
}

/** The command is missing (ENOENT). （コマンドが存在しない（ENOENT）状態を模擬する） */
const mockExecError = () => queueExec(errorWith('ENOENT', { code: 'ENOENT' }));

/**
 * Node's maxBuffer overrun: the child is killed, partial stdout is
 * delivered, error.code is 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'.
 *
 * 日本語
 * Node の maxBuffer 超過を模擬する: 子プロセスは kill され、途中までの stdout が渡され、
 * error.code は 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' になる。
 */
const maxBufferError = (message: string) =>
  errorWith(message, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
const mockMaxBufferExceeded = (partialStdout: string) =>
  queueExec(maxBufferError('stdout maxBuffer length exceeded'), partialStdout);

// 【補足】`pdftotext -v`（存在確認）が成功した結果を積む。
const mockPdftotextAvailable = () =>
  mockExecResult({ stderr: 'pdftotext version 24.02.0' });

// 【補足】call 回目の execFile 呼び出しに渡された引数配列を取り出す（0 回目は通常、存在確認の -v）。
const execArgs = (call: number) =>
  mockExecFile.mock.calls[call]![1] as string[];

/** Asserts a failed result whose error matches `text`. （失敗結果であり、そのエラーが `text` に一致することを検証する） */
function expectError(
  result: { success: true } | { success: false; error: string },
  text: string | RegExp,
) {
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error).toMatch(text);
}

/** Asserts a successful extraction and returns its text. （抽出が成功したことを検証し、そのテキストを返す） */
function expectText(result: Awaited<ReturnType<typeof extractPDFText>>) {
  expect(result.success).toBe(true);
  return result.success ? result.text : '';
}

describe('pdf utilities', () => {
  // 【補足】pdf.ts はコマンドの存在確認結果をモジュール内にキャッシュするため、テストごとにリセットする。
  beforeEach(() => {
    vi.clearAllMocks();
    resetPdftotextCache();
    resetPdftoppmCache();
  });

  // 【補足】中断時、execFile のコールバックに AbortError が来ても、子プロセスの 'close' イベントまでは
  // 結果を確定しない（pdftoppm なら一時ディレクトリの削除も close 後）ことを検証する。
  // 早く確定すると、まだ動いている子プロセスが一時ディレクトリへ書き込んでいる最中に削除してしまう恐れがある。
  // pdfinfo 以外は最初に存在確認（-v）の呼び出しがあるので、その結果を先に積んでいる。
  it.each(['pdfinfo', 'pdftotext', 'pdftoppm'])(
    'does not settle cancelled %s at its abort callback before child close',
    async (command) => {
      if (command !== 'pdfinfo') mockExecResult();
      const child = Object.assign(new EventEmitter(), { pid: 123 });
      let callback!: ExecCallback;
      mockExecFile.mockImplementationOnce(
        (_command: unknown, _args: unknown, _options: unknown, cb: unknown) => {
          callback = cb as ExecCallback;
          return child as ReturnType<typeof execFile>;
        },
      );
      const controller = new AbortController();
      const operation =
        command === 'pdfinfo'
          ? getPDFPageCount('/test.pdf', controller.signal)
          : command === 'pdftotext'
            ? extractPDFText('/test.pdf', { signal: controller.signal })
            : renderPDFPagesToImages('/test.pdf', {
                signal: controller.signal,
              });
      await vi.waitFor(() => expect(callback).toBeDefined());
      let settled = false;
      const outcome = operation.then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      controller.abort();
      callback(errorWith('cancelled', { name: 'AbortError' }), '', '');
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      if (command === 'pdftoppm') {
        const { rm } = await import('node:fs/promises');
        expect(rm).not.toHaveBeenCalled();
      }
      child.emit('close');
      expect(await outcome).toMatchObject({ name: 'AbortError' });
      if (command === 'pdftoppm') {
        const { rm } = await import('node:fs/promises');
        expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
          recursive: true,
          force: true,
        });
      }
    },
  );

  // 【補足】存在確認（pdftotext -v）は複数の呼び出し元で共有される。1 つ目の呼び出し元が中断しても、
  // 共有の確認処理自体はその signal に縛られず、2 つ目の呼び出し元は正常に結果を得られることを確認する。
  it('does not bind a shared availability probe to one caller signal', async () => {
    let callback!: ExecCallback;
    mockExecFile.mockImplementationOnce(
      (_command: unknown, _args: unknown, _options: unknown, cb: unknown) => {
        callback = cb as ExecCallback;
        return {} as ReturnType<typeof execFile>;
      },
    );
    const controller = new AbortController();
    const cancelled = extractPDFText('/first.pdf', {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const other = extractPDFText('/second.pdf');
    controller.abort();
    mockExecResult({ stdout: 'second caller text' });
    callback(null, '', '');
    expect(await cancelled).toMatchObject({ name: 'AbortError' });
    expect(await other).toEqual({ success: true, text: 'second caller text' });
    expect(mockExecFile.mock.calls[0]![2]).not.toHaveProperty('signal');
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  // 【補足】中断後に子プロセスが close しない（ハングした）場合でも永遠に待たないことを検証する。
  // 手順: 中断 → 1 秒後に SIGKILL → さらに 1 秒待っても close が来なければ、unref（イベントループが
  // 子プロセスの終了を待たないようにする）と stdout/stderr の破棄をして AbortError で終える。
  // 最後にタイマーが残っていないことも確認する。
  it.each(['pdfinfo', 'pdftotext', 'pdftoppm'])(
    'bounds cancelled %s even when SIGKILL produces no close event',
    async (command) => {
      if (command !== 'pdfinfo') mockExecResult();
      const child = Object.assign(new EventEmitter(), {
        pid: 123,
        kill: vi.fn(),
        unref: vi.fn(),
        stdout: { destroy: vi.fn() },
        stderr: { destroy: vi.fn() },
      });
      let callback!: ExecCallback;
      mockExecFile.mockImplementationOnce(
        (_command: unknown, _args: unknown, _options: unknown, cb: unknown) => {
          callback = cb as ExecCallback;
          return child as unknown as ReturnType<typeof execFile>;
        },
      );
      const controller = new AbortController();
      const operation =
        command === 'pdfinfo'
          ? getPDFPageCount('/test.pdf', controller.signal)
          : command === 'pdftotext'
            ? extractPDFText('/test.pdf', { signal: controller.signal })
            : renderPDFPagesToImages('/test.pdf', {
                signal: controller.signal,
              });
      await vi.waitFor(() => expect(callback).toBeDefined());
      let settled = false;
      const outcome = operation.catch((error: unknown) => {
        settled = true;
        return error;
      });
      vi.useFakeTimers();
      try {
        controller.abort();
        callback(errorWith('cancelled', { name: 'AbortError' }), '', '');
        await vi.advanceTimersByTimeAsync(999);
        expect(child.kill).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect(await outcome).toMatchObject({ name: 'AbortError' });
        expect(child.unref).toHaveBeenCalledOnce();
        expect(child.stdout.destroy).toHaveBeenCalledOnce();
        expect(child.stderr.destroy).toHaveBeenCalledOnce();
        if (command === 'pdftoppm') {
          const { rm } = await import('node:fs/promises');
          expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
            recursive: true,
            force: true,
          });
        }
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  // 【補足】getPDFPageCount は通常、失敗時に null（ページ数不明）を返すが、中断の場合は null にせず
  // 中断理由のエラーをそのまま reject すること（呼び出し側が中断を検知できるように）。
  it('propagates page-count cancellation instead of returning unknown', async () => {
    const controller = new AbortController();
    const cancelled = new Error('page-count-cancelled');
    mockExecFile.mockImplementationOnce(
      (_command: unknown, _args: unknown, options: unknown, cb: unknown) => {
        expect(options).toMatchObject({ signal: controller.signal });
        controller.abort(cancelled);
        (cb as ExecCallback)(cancelled, '', '');
        return {} as ReturnType<typeof execFile>;
      },
    );
    await expect(getPDFPageCount('/test.pdf', controller.signal)).rejects.toBe(
      cancelled,
    );
  });

  // 【補足】画像化の中断でも、一時ディレクトリを削除してから中断エラーを返し、出力の読み取りには進まないこと。
  it('propagates pathname render cancellation after output cleanup', async () => {
    const controller = new AbortController();
    const cancelled = new Error('page-render-cancelled');
    mockExecResult();
    mockExecFile.mockImplementationOnce(
      (_command: unknown, _args: unknown, options: unknown, cb: unknown) => {
        expect(options).toMatchObject({ signal: controller.signal });
        controller.abort(cancelled);
        (cb as ExecCallback)(cancelled, '', '');
        return {} as ReturnType<typeof execFile>;
      },
    );
    await expect(
      renderPDFPagesToImages('/test.pdf', { signal: controller.signal }),
    ).rejects.toBe(cancelled);
    expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
      recursive: true,
      force: true,
    });
    expect(mockReaddir).not.toHaveBeenCalled();
  });

  // 【補足】大きな PDF を一度に読ませないための予算ポリシー。10 ページを超える（pdfinfo が使えない場合は
  // ファイルサイズから推定する）PDF はページ範囲の指定を要求し、抽出テキストのトークン数を見積もって
  // 多すぎればモデルに「pages パラメータで範囲を狭めて」と案内する。案内文は文字列全体で厳密に検証する。
  describe('PDF budget policy helpers', () => {
    it('requires pages when pdfinfo reports more than the full-text page limit', () => {
      expect(shouldRequirePDFPageRange(11, 64 * 1024)).toEqual({
        required: true,
        effectivePageCount: 11,
        hadPdfInfo: true,
      });
    });

    it('does not require pages for small PDFs', () => {
      expect(shouldRequirePDFPageRange(10, 2 * 1024 * 1024)).toEqual({
        required: false,
        effectivePageCount: 10,
        hadPdfInfo: true,
      });
    });

    it('falls back to a size heuristic when pdfinfo is unavailable', () => {
      expect(shouldRequirePDFPageRange(null, 2 * 1024 * 1024)).toEqual({
        required: true,
        effectivePageCount: 21,
        hadPdfInfo: false,
      });
    });

    it('estimates dense ASCII PDF text output tokens with wrapper allowance', () => {
      expect(estimatePDFTextOutputTokens('x'.repeat(64_000))).toBe(16_016);
    });

    it('estimates dense non-ASCII PDF text conservatively', () => {
      expect(estimatePDFTextOutputTokens('一'.repeat(45_000))).toBe(49_517);
    });

    it('builds exact page-range guidance for pdfinfo-backed and heuristic counts', () => {
      expect(
        buildLargePDFGuidance('paper.pdf', {
          required: true,
          effectivePageCount: 42,
          hadPdfInfo: true,
        }),
      ).toBe(
        "PDF \"paper.pdf\" has 42 pages, which is too many to read at once. Use the 'pages' parameter to read a specific page range such as '1-5'. Maximum 20 pages per request.",
      );
      expect(
        buildLargePDFGuidance('scan.pdf', {
          required: true,
          effectivePageCount: 21,
          hadPdfInfo: false,
        }),
      ).toBe(
        "PDF \"scan.pdf\" appears to have about 21 pages, which is too many to read at once. Use the 'pages' parameter to read a specific page range such as '1-5'. Maximum 20 pages per request.",
      );
    });

    it('builds exact dense-text guidance for range and single-page reads', () => {
      const defaultRangeGuidance =
        "PDF text extracted from \"paper.pdf\" is too large to return safely (12345 estimated tokens; limit 12000). Use the 'pages' parameter with a narrower range, for example '1-2' or a single page.";
      const fivePageRangeGuidance =
        "PDF text extracted from \"paper.pdf\" is too large to return safely (12345 estimated tokens; limit 12000). Use the 'pages' parameter with fewer pages, for example '1-3' or a single page.";
      const twoPageRangeGuidance =
        "PDF text extracted from \"paper.pdf\" is too large to return safely (12345 estimated tokens; limit 12000). Use the 'pages' parameter with a single page, for example '1'.";
      const singlePageGuidance =
        'PDF text extracted from "paper.pdf" is too large to return safely (12345 estimated tokens; limit 12000). The selected page exceeds the output limit. Use a native PDF-capable model, split the page content externally, or extract a smaller section with another tool.';

      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345)).toBe(
        defaultRangeGuidance,
      );
      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345, '1-5')).toBe(
        fivePageRangeGuidance,
      );
      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345, '1-2')).toBe(
        twoPageRangeGuidance,
      );
      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345, '1')).toBe(
        singlePageGuidance,
      );
      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345, '1-1')).toBe(
        singlePageGuidance,
      );
      expect(buildPDFTextTooLargeGuidance('paper.pdf', 12_345, '1 - 1')).toBe(
        singlePageGuidance,
      );
    });
  });

  // 【補足】read_file ツールの pages パラメータ（'5', '1-10', '3-' など）をパースする。不正な入力は null。
  describe('parsePDFPageRange', () => {
    it.each([
      ['should parse a single page', '5', 5, 5],
      ['should parse a page range', '1-10', 1, 10],
      ['should parse an open-ended range', '3-', 3, Infinity],
      ['should handle whitespace', '  5  ', 5, 5],
    ])('%s', (_title, input, firstPage, lastPage) => {
      expect(parsePDFPageRange(input)).toEqual({ firstPage, lastPage });
    });

    it.each([
      ['should return null for empty string', ['', '  ']],
      ['should return null for zero page', ['0']],
      ['should return null for negative page', ['-1']],
      ['should return null for inverted range', ['10-5']],
      ['should return null for non-numeric input', ['abc', '1-abc']],
      // Whole-string validation: parseInt() would accept each of these.
      // 文字列全体を検証する: parseInt() ならこれらはどれも受け付けてしまう。
      // 【補足】parseInt('5abc') は 5 を返すなど、末尾のゴミを黙って無視するため。
      [
        'should reject malformed tokens that parseInt would silently truncate',
        ['5abc', '1-2-3', '1-2x', '1x-2', '1.5', '+5'],
      ],
    ])('%s', (_title, inputs) => {
      for (const input of inputs) expect(parsePDFPageRange(input)).toBeNull();
    });

    it('should tolerate whitespace around the range hyphen', () => {
      // Preserves compatibility with the old parseInt-based parser, which
      // skipped leading whitespace on each side of the hyphen.
      // 旧来の parseInt ベースのパーサーとの互換性を保つ。旧パーサーはハイフンの両側の先頭空白を読み飛ばしていた。
      expect(parsePDFPageRange('1 - 5')).toEqual({ firstPage: 1, lastPage: 5 });
      expect(parsePDFPageRange('1-  5')).toEqual({ firstPage: 1, lastPage: 5 });
      expect(parsePDFPageRange('  2 -  7  ')).toEqual({
        firstPage: 2,
        lastPage: 7,
      });
      expect(parsePDFPageRange('3 -')).toEqual({
        firstPage: 3,
        lastPage: Infinity,
      });
    });

    it('should reject page numbers past the safe precision limit', () => {
      // Number('999999999999999998') === Number('999999999999999999') due
      // to IEEE-754 precision loss. Without a hard ceiling, that made
      // "999999999999999998-999999999999999999" look like a 1-page range
      // and sneak past the 20-page validator in read-file.ts.
      // IEEE-754（倍精度浮動小数点）の精度落ちにより Number('999999999999999998') === Number('999999999999999999') になる。
      // 明確な上限が無いと "999999999999999998-999999999999999999" が 1 ページの範囲に見え、
      // read-file.ts の「最大 20 ページ」の検証をすり抜けてしまっていた。
      expect(parsePDFPageRange('999999999999999999')).toBeNull();
      expect(
        parsePDFPageRange('999999999999999998-999999999999999999'),
      ).toBeNull();
      // Just past the documented cap (1_000_000) also rejected.
      // 文書化された上限（1_000_000）をわずかに超える値も拒否される。
      expect(parsePDFPageRange('1000001')).toBeNull();
      expect(parsePDFPageRange('1-1000001')).toBeNull();
    });
  });

  // 【補足】pdftotext がインストールされているかの確認（`pdftotext -v` を実行）。結果はキャッシュし、
  // 同時に複数呼ばれても子プロセスは 1 つだけ起動する（実行中の Promise を共有する）。
  describe('isPdftotextAvailable', () => {
    it('should return true when pdftotext is available', async () => {
      mockPdftotextAvailable();
      expect(await isPdftotextAvailable()).toBe(true);
    });

    it('should return true when exit code is 0 even without stderr (sandboxed)', async () => {
      // Exit code is the reliable signal. Earlier implementation relied on
      // stderr having bytes, which flaked to false when stderr was
      // suppressed by a container / CI wrapper.
      // 終了コードが信頼できる判定材料。以前の実装は stderr に出力があることに頼っていたため、
      // コンテナや CI のラッパーが stderr を抑制すると不安定に false になっていた。
      mockExecResult();
      expect(await isPdftotextAvailable()).toBe(true);
    });

    it('should return false when pdftotext is not installed', async () => {
      mockExecError();
      expect(await isPdftotextAvailable()).toBe(false);
    });

    it('should cache the result', async () => {
      mockPdftotextAvailable();
      await isPdftotextAvailable();
      await isPdftotextAvailable();
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });

    it('should dedupe concurrent callers to a single subprocess spawn', async () => {
      // Returning a delayed result lets us start multiple callers before
      // the first resolves — without in-flight promise caching each one
      // would have spawned its own pdftotext -v probe.
      // 結果を遅らせて返すことで、最初の呼び出しが解決する前に複数の呼び出しを開始できる。
      // 実行中の Promise をキャッシュしていなければ、それぞれが独自に pdftotext -v を起動していたはず。
      mockExecFile.mockImplementation(
        (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
          const callback = cb as ExecCallback;
          setTimeout(() => callback(null, '', 'pdftotext version 24.02.0'), 10);
          return {} as ReturnType<typeof execFile>;
        },
      );

      const [a, b, c] = await Promise.all([
        isPdftotextAvailable(),
        isPdftotextAvailable(),
        isPdftotextAvailable(),
      ]);

      expect(a).toBe(true);
      expect(b).toBe(true);
      expect(c).toBe(true);
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });

    it('resetPdftotextCache should allow re-probing after a failed first attempt', async () => {
      // The in-flight slot is cleared in a `.finally` so a transient probe
      // failure can't leave the cache stuck on a rejected promise. After
      // `resetPdftotextCache()`, the second call must reach the subprocess
      // again and observe the new (now-installed) state.
      // 実行中スロットは `.finally` でクリアされるので、一時的な確認失敗でキャッシュが reject 済みの
      // Promise に固定されることはない。`resetPdftotextCache()` の後の 2 回目の呼び出しは、再びサブプロセスを
      // 実行し、新しい（インストール済みになった）状態を観測しなければならない。
      mockExecError();
      expect(await isPdftotextAvailable()).toBe(false);

      resetPdftotextCache();
      mockPdftotextAvailable();
      expect(await isPdftotextAvailable()).toBe(true);
      expect(mockExecFile).toHaveBeenCalledTimes(2);
    });
  });

  // 【補足】pdfinfo の出力の "Pages: N" 行からページ数を取り出す。失敗・未インストール時は null（不明）。
  describe('getPDFPageCount', () => {
    it('should return page count from pdfinfo output', async () => {
      mockExecResult({
        stdout:
          'Title:          Test\nPages:          42\nPage size:      612 x 792 pts',
      });
      expect(await getPDFPageCount('/test.pdf')).toBe(42);
    });

    it('should return null when pdfinfo fails', async () => {
      mockExecResult({ stderr: 'error', code: 1 });
      expect(await getPDFPageCount('/test.pdf')).toBeNull();
    });

    it('should return null when pdfinfo is not installed', async () => {
      mockExecError();
      expect(await getPDFPageCount('/test.pdf')).toBeNull();
    });
  });

  // Each extraction first queues the pdftotext availability probe, then the
  // extraction call itself (execFile call 1).
  // 各抽出テストでは、まず pdftotext の存在確認の結果を積み、次に抽出呼び出し自体（execFile の 1 回目、0 始まり）の結果を積む。
  describe('extractPDFText', () => {
    it('should extract text from a PDF', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stdout: 'Hello World\nThis is a PDF.' });

      expect(await extractPDFText('/test.pdf')).toEqual({
        success: true,
        text: 'Hello World\nThis is a PDF.',
      });
    });

    it('should pass page range options to pdftotext', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stdout: 'Page 2 content' });

      await extractPDFText('/test.pdf', { firstPage: 2, lastPage: 5 });
      const args = execArgs(1);
      expect(args).toContain('-f');
      expect(args).toContain('2');
      expect(args).toContain('-l');
      expect(args).toContain('5');
    });

    it('should quote the filename with -- so hyphen-prefixed paths are not parsed as options', async () => {
      // Without `--`, a filename like `-opw=X.pdf` is treated by poppler
      // as the `-opw` (owner password) option, since execFile passes each
      // element as a separate argv entry but poppler itself parses argv.
      // `--` が無いと、`-opw=X.pdf` のようなファイル名は poppler に `-opw`（オーナーパスワード）オプションとして
      // 解釈されてしまう。execFile は各要素を別々の argv として渡す（シェルを通さない）が、argv を解釈するのは
      // poppler 自身だからである。
      // 【補足】`--` は「ここから先はオプションではない」を示す慣例的な区切り（引数インジェクション対策）。
      mockPdftotextAvailable();
      mockExecResult({ stdout: 'dummy content' });

      await extractPDFText('/tmp/-opw=X.pdf');
      const args = execArgs(1);
      const dashDashIndex = args.indexOf('--');
      const fileIndex = args.indexOf('/tmp/-opw=X.pdf');
      expect(dashDashIndex).toBeGreaterThanOrEqual(0);
      expect(fileIndex).toBeGreaterThan(dashDashIndex);
    });

    it('should not pass lastPage for Infinity', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stdout: 'Page content' });

      await extractPDFText('/test.pdf', { firstPage: 3, lastPage: Infinity });
      const args = execArgs(1);
      expect(args).toContain('-f');
      expect(args).toContain('3');
      expect(args).not.toContain('-l');
    });

    it('should return error when pdftotext is not installed', async () => {
      mockExecError();
      expectError(
        await extractPDFText('/test.pdf'),
        'pdftotext is not installed',
      );
    });

    it('should detect password-protected PDFs', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stderr: 'Incorrect password', code: 1 });
      expectError(await extractPDFText('/test.pdf'), 'password-protected');
    });

    it('should detect corrupted PDFs', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stderr: 'PDF file is damaged', code: 1 });
      expectError(await extractPDFText('/test.pdf'), 'corrupted or invalid');
    });

    // 【補足】出力が 100000 文字を超えたら切り詰め、pages パラメータで範囲指定するよう案内を付ける。
    it('should truncate very large text output', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stdout: 'x'.repeat(200000) });

      const text = expectText(await extractPDFText('/test.pdf'));
      expect(text.length).toBeLessThan(110000);
      expect(text).toContain('text truncated at 100000 characters');
      expect(text).toContain("'pages' parameter");
    });

    it('should treat maxBuffer overrun as truncation, not a generic failure', async () => {
      // A text-dense PDF whose output exceeded the execFile maxBuffer: we
      // should recover the partial output and return success with the
      // truncation note, not fail with "pdftotext failed:" or "pdftotext
      // execution failed:".
      // テキストが詰まった PDF で出力が execFile の maxBuffer を超えた場合: "pdftotext failed:" や
      // "pdftotext execution failed:" で失敗させるのではなく、途中までの出力を回収し、
      // 切り詰めの注記付きで成功として返すべき。
      mockPdftotextAvailable();
      mockMaxBufferExceeded('y'.repeat(200000));

      const text = expectText(await extractPDFText('/test.pdf'));
      expect(text.length).toBeLessThan(110000);
      expect(text).toContain('text truncated');
      expect(text).toContain("'pages' parameter");
    });

    // 【補足】日本語などのマルチバイト文字は文字数が少なくてもバイト数で maxBuffer を超える。その場合は
    // 「100000 文字」ではなく「バッファ上限」に達した旨の注記になることを確認する。
    it('should recover maxBuffer overrun when UTF-8 bytes exceed the threshold', async () => {
      mockPdftotextAvailable();
      mockMaxBufferExceeded('一'.repeat(70_000));

      const text = expectText(await extractPDFText('/test.pdf'));
      expect(text).toContain('text truncated');
      expect(text).toContain('PDF text buffer limit');
      expect(text).not.toContain('100000 characters');
      expect(text).toContain("'pages' parameter");
    });

    it('should NOT treat maxBuffer overrun as success when stdout is tiny', async () => {
      // If pdftotext spilled into maxBuffer-exceeded with very little
      // stdout, the overrun was probably caused by stderr warnings —
      // pretending we got a valid extraction would feed garbage to the
      // model. Re-run the password/corrupt detectors on the stderr we
      // did capture, then fall back to a generic failure.
      // stdout がごくわずかなのに maxBuffer 超過になった場合、原因はおそらく stderr の警告の大量出力である。
      // 有効な抽出ができたふりをするとモデルにゴミを渡すことになる。取得できた stderr に対して
      // パスワード保護/破損の判定をやり直し、どれにも当たらなければ一般的な失敗として扱う。
      mockPdftotextAvailable();
      // Tiny stdout, password-related stderr spam.
      // わずかな stdout と、パスワード関連の stderr の大量出力。
      queueExec(
        maxBufferError('maxBuffer'),
        'x',
        'Incorrect password '.repeat(20000),
      );
      expectError(await extractPDFText('/test.pdf'), 'password-protected');
    });

    // Node's execFile timeout: killed=true, no numeric code. The signal is
    // SIGTERM on POSIX; on Windows Node terminates via TerminateProcess and
    // `signal` is typically null. Both must classify as a timeout, not as a
    // generic execution failure.
    // Node の execFile のタイムアウト: killed=true で、数値の終了コードは無い。POSIX ではシグナルは SIGTERM。
    // Windows では Node が TerminateProcess で終了させるため `signal` は通常 null になる。
    // どちらも一般的な実行失敗ではなく、タイムアウトとして分類しなければならない。
    const timeoutError = (signal: string | null) =>
      errorWith('Command failed: pdftotext', { killed: true, signal });

    it('should surface a dedicated error on timeout', async () => {
      mockPdftotextAvailable();
      queueExec(timeoutError('SIGTERM'));
      expectError(await extractPDFText('/test.pdf'), /timed out/i);
    });

    it('should surface a dedicated error on Windows-style timeout (signal=null)', async () => {
      mockPdftotextAvailable();
      queueExec(timeoutError(null));
      expectError(await extractPDFText('/test.pdf'), /timed out/i);
    });

    it('should report empty output', async () => {
      mockPdftotextAvailable();
      mockExecResult({ stdout: '   ' });
      expectError(await extractPDFText('/test.pdf'), 'no text output');
    });
  });

  // 【補足】pdftoppm で各ページを JPEG 画像に変換し、base64 化して返す。テキストを抽出できない
  // スキャン PDF を、画像入力に対応したモデルに見せるための経路。
  describe('renderPDFPagesToImages', () => {
    // Queue the `pdftoppm -v` availability probe as successful. It runs once
    // per render call because resetPdftoppmCache clears the cache each test.
    // `pdftoppm -v`（存在確認）が成功した結果を積む。resetPdftoppmCache が各テストでキャッシュを消すので、
    // 画像化の呼び出しごとに 1 回実行される。
    const mockAvailable = () =>
      mockExecResult({ stderr: 'pdftoppm version 24.02.0' });
    // Probe and render succeed; the temp dir then lists `files`.
    // 存在確認と画像化が成功し、その後一時ディレクトリの一覧が `files` になる状態を作る。
    const mockRendered = (files: string[]) => {
      mockAvailable();
      mockExecResult();
      mockReaddir.mockResolvedValue(files as never);
    };

    it('renders pages to base64 JPEG images, numerically sorted', async () => {
      // Returned out of order to prove numeric (not lexical) sorting.
      // （辞書順ではなく）数値順にソートされることを示すため、順不同で返す。
      // 【補足】辞書順だと page-10 が page-2 より前に来てしまうため、数値として比較する必要がある。
      mockRendered(['page-2.jpg', 'page-1.jpg']);
      mockReadFile
        .mockResolvedValueOnce(Buffer.from('page-one-bytes'))
        .mockResolvedValueOnce(Buffer.from('page-two-bytes'));

      const result = await renderPDFPagesToImages('/test.pdf');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.images).toEqual([
          {
            data: Buffer.from('page-one-bytes').toString('base64'),
            mimeType: 'image/jpeg',
          },
          {
            data: Buffer.from('page-two-bytes').toString('base64'),
            mimeType: 'image/jpeg',
          },
        ]);
        expect(result.bytesTruncated).toBe(false);
      }
      const renderCall = mockExecFile.mock.calls[1]!;
      expect(renderCall[0]).toBe('pdftoppm');
      expect(renderCall[1]).toEqual(
        expect.arrayContaining(['-jpeg', '-scale-to']),
      );
    });

    it('forwards an explicit page range to pdftoppm', async () => {
      mockRendered(['page-3.jpg']);
      mockReadFile.mockResolvedValue(Buffer.from('x'));

      await renderPDFPagesToImages('/test.pdf', { firstPage: 3, lastPage: 5 });

      const args = execArgs(1);
      expect(args[args.indexOf('-f') + 1]).toBe('3');
      expect(args[args.indexOf('-l') + 1]).toBe('5');
    });

    it('omits -l for an open-ended (Infinity) last page', async () => {
      mockRendered(['page-1.jpg']);
      mockReadFile.mockResolvedValue(Buffer.from('x'));

      await renderPDFPagesToImages('/test.pdf', {
        firstPage: 1,
        lastPage: Infinity,
      });

      expect(execArgs(1)).toContain('-f');
      expect(execArgs(1)).not.toContain('-l');
    });

    it('returns an install hint when pdftoppm is unavailable', async () => {
      mockExecError(); // `-v` probe fails with ENOENT （`-v` の存在確認が ENOENT で失敗する）
      const result = await renderPDFPagesToImages('/test.pdf');
      expect(result).toEqual({
        success: false,
        error: PDF_RENDER_UNAVAILABLE_MESSAGE,
      });
      // Only the availability probe ran; no render invocation followed.
      // 存在確認だけが実行され、その後の画像化の呼び出しは無い。
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });

    it('maps password-protected PDFs to a clear error', async () => {
      mockAvailable();
      mockExecResult({
        stderr: 'Command Line Error: Incorrect password',
        code: 1,
      });
      expectError(
        await renderPDFPagesToImages('/test.pdf'),
        'password-protected',
      );
    });

    it('maps corrupt PDFs to a clear error', async () => {
      mockAvailable();
      mockExecResult({ stderr: 'Syntax Error: Document is damaged', code: 1 });
      expectError(await renderPDFPagesToImages('/test.pdf'), 'corrupted');
    });

    // 【補足】ここからの 2 件は、パスではなくファイルハンドル（fd）で PDF を渡す経路（Linux/macOS のみ）。
    // 出力ディレクトリも open して dev/ino を照合し、差し替え攻撃を防ぎながら読む実装になっている。
    // 1 件目: 一時ディレクトリの削除（rm）が EACCES で失敗しても、例外にせず画像化の結果（ここでは
    // 「画像出力なし」のエラー）をそのまま返すこと。
    it.skipIf(!['linux', 'darwin'].includes(process.platform))(
      'keeps the render result when descriptor cleanup fails',
      async () => {
        vi.mocked(execPDFCommandFromHandle).mockResolvedValue({
          stdout: '',
          stderr: '',
          code: 0,
          maxBufferExceeded: false,
          timedOut: false,
        });
        vi.mocked(open).mockResolvedValue({
          fd: 8,
          stat: async () => ({
            dev: 1,
            ino: 2,
            isDirectory: () => true,
            isFile: () => false,
          }),
          close: async () => undefined,
        } as unknown as FileHandle);
        vi.mocked(lstat).mockResolvedValue({
          dev: 1,
          ino: 2,
          isDirectory: () => true,
        } as unknown as Awaited<ReturnType<typeof lstat>>);
        mockReaddir.mockResolvedValue([] as never);
        vi.mocked(rm).mockRejectedValueOnce(
          Object.assign(new Error('EACCES'), { code: 'EACCES' }),
        );

        const result = await renderPDFPagesToImages({ fd: 3 } as FileHandle);

        expect(result).toEqual({
          success: false,
          error: expect.stringMatching(/no image output/),
        });
        expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
          recursive: true,
          force: true,
        });
      },
    );

    // 【補足】2 件目: base64 上限 4 バイトに対し、ページ画像のサイズ（stat の size）を読む前に確認すること。
    // 3 バイト → base64 で 4 バイトなので読み込んで成功、4 バイト → base64 で 8 バイトになり、
    // 読み込まずに tooLarge で失敗する。どちらでも開いたハンドルは閉じ、呼び出し元の入力ハンドルは閉じない。
    it.skipIf(!['linux', 'darwin'].includes(process.platform)).each([3, 4])(
      'checks a descriptor page of %i bytes before reading against a 4-byte base64 ceiling',
      async (size) => {
        vi.mocked(execPDFCommandFromHandle).mockResolvedValue({
          stdout: '',
          stderr: '',
          code: 0,
          maxBufferExceeded: false,
          timedOut: false,
        });
        const directory = {
          fd: 8,
          stat: async () => ({ dev: 1, ino: 2, isDirectory: () => true }),
          close: vi.fn(async () => undefined),
        };
        const output = {
          fd: 9,
          stat: async () => ({ size, isFile: () => true }),
          read: vi.fn(async (buffer: Buffer) => {
            Buffer.from('abc').copy(buffer);
            return { bytesRead: 3, buffer };
          }),
          close: vi.fn(async () => undefined),
        };
        vi.mocked(open)
          .mockResolvedValueOnce(directory as unknown as FileHandle)
          .mockResolvedValueOnce(output as unknown as FileHandle);
        vi.mocked(lstat).mockResolvedValue({
          dev: 1,
          ino: 2,
          isDirectory: () => true,
        } as unknown as Awaited<ReturnType<typeof lstat>>);
        mockReaddir.mockResolvedValueOnce(['page-1.jpg'] as never);
        const input = { fd: 3, close: vi.fn() } as unknown as FileHandle;
        const result = await renderPDFPagesToImages(input, {
          maxTotalBase64Bytes: 4,
        });
        if (size === 3) {
          expect(result).toEqual({
            success: true,
            images: [{ data: 'YWJj', mimeType: 'image/jpeg' }],
            bytesTruncated: false,
          });
          expect(output.read).toHaveBeenCalledOnce();
        } else {
          expect(result).toMatchObject({ success: false, tooLarge: true });
          expect(output.read).not.toHaveBeenCalled();
        }
        expect(output.close).toHaveBeenCalledOnce();
        expect(directory.close).toHaveBeenCalledOnce();
        expect(input.close).not.toHaveBeenCalled();
        expect(mockReadFile).not.toHaveBeenCalled();
        expect(readFileWithinBase64Limit).not.toHaveBeenCalled();
        expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
          recursive: true,
          force: true,
        });
      },
    );

    it('errors when pdftoppm produces no images', async () => {
      mockRendered([]);
      expectError(await renderPDFPagesToImages('/test.pdf'), 'no image output');
    });

    it('caps total payload size and flags truncation instead of dropping silently', async () => {
      mockRendered(['page-1.jpg', 'page-2.jpg']);
      // The first page alone (~27MB base64) already exceeds the 25MB cap, so
      // the second page is dropped and the result is flagged.
      // 最初のページだけで（base64 で約 27MB）25MB の上限を超えるので、2 ページ目は捨てられ、結果に切り詰めフラグが立つ。
      // 【補足】既定の上限では最初のページは超過していても必ず含める仕様（何も返さないよりは良いため）。
      mockReadFile
        .mockResolvedValueOnce(Buffer.alloc(20 * 1024 * 1024))
        .mockResolvedValueOnce(Buffer.from('second-page'));

      const result = await renderPDFPagesToImages('/test.pdf');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.images).toHaveLength(1);
        expect(result.bytesTruncated).toBe(true);
      }
    });

    // 【補足】呼び出し側が上限（maxTotalBase64Bytes）を明示した場合は、最初のページでも超過なら
    // tooLarge で失敗させる。readFileWithinBase64Limit が undefined を返す＝上限超過を意味する。
    it('applies the caller ceiling to the first page and cleans up', async () => {
      mockRendered(['page-1.jpg']);
      vi.mocked(readFileWithinBase64Limit).mockResolvedValueOnce(undefined);
      const result = await renderPDFPagesToImages('/test.pdf', {
        maxTotalBase64Bytes: 4,
      });
      expect(result).toMatchObject({ success: false, tooLarge: true });
      expect(readFileWithinBase64Limit).toHaveBeenLastCalledWith(
        '/tmp/pdf-render-test/page-1.jpg',
        4,
        undefined,
      );
      const { rm } = await import('node:fs/promises');
      expect(rm).toHaveBeenCalledWith('/tmp/pdf-render-test', {
        recursive: true,
        force: true,
      });
      expect(mockReadFile).not.toHaveBeenCalled();
    });

    // 【補足】1 ページ目で上限ちょうど（'abc' → base64 'YWJj' の 4 バイト）を使い切った場合、2 ページ目は
    // 残り 0 バイトで読み込みを試みて超過となり、1 ページ目だけ返して bytesTruncated: true になる。
    it('accepts the exact aggregate ceiling and stops before encoding an oversized next page', async () => {
      mockRendered(['page-1.jpg', 'page-2.jpg']);
      vi.mocked(readFileWithinBase64Limit)
        .mockResolvedValueOnce(Buffer.from('abc'))
        .mockResolvedValueOnce(undefined);
      const result = await renderPDFPagesToImages('/test.pdf', {
        maxTotalBase64Bytes: 4,
      });
      expect(result).toEqual({
        success: true,
        images: [{ data: 'YWJj', mimeType: 'image/jpeg' }],
        bytesTruncated: true,
      });
      expect(readFileWithinBase64Limit).toHaveBeenLastCalledWith(
        '/tmp/pdf-render-test/page-2.jpg',
        0,
        undefined,
      );
      expect(mockReadFile).not.toHaveBeenCalled();
    });
  });
});
