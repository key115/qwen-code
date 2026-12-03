/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImageResizeError } from '../utils/imageReader.js';
import {
  maybeResizeAndDownsampleImageBuffer,
  readImageWithMediaLimits,
} from '../utils/imageReader.js';
import {
  materializePastedContents,
  preparePastedImage,
  processPastedImages,
  storeImages,
} from './image-pipeline.js';

// 【補足】このファイルの役割: input/image-pipeline.ts（TUI に貼り付けられた画像を、LLM API に送る
// base64 の画像ブロックへ変換する処理）を検証する。主な対象:
//   - preparePastedImage(): 貼り付け直後にバックグラウンドで画像を読み込む「先行準備（prewarm）」
//     （TUI の packages/harness/cli/src/ui/hooks/useClipboardPaste.ts から呼ばれる）
//   - materializePastedContents(): 送信時に、ファイルパスだけを持つ貼り付け画像を実データに確定させる
//   - processPastedImages(): processor.ts から呼ばれ、画像ブロックの生成・保存・失敗時の格下げを行う
//   - storeImages(): 貼り付け画像をディスクへ保存する（ファイル名・拡張子の扱い）
// 「先行準備と送信が重なっても読み込みは 1 回」「キャンセルが先行準備にも伝わる」「1 枚の失敗で送信全体を
// 失敗させない」「二重にリサイズしない」といった、性能と堅牢性に関わる約束を固定している。
//
// 【補足】画像の読み込み（readImageWithMediaLimits）とリサイズ（maybeResizeAndDownsampleImageBuffer）だけを
// モックに差し替え、他の関数は本物を使う部分モック。importOriginal で元のモジュールを取得し、スプレッドで上書きする
// （Mockito の spy で一部メソッドだけ stub するのに近い）。
vi.mock('../utils/imageReader.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/imageReader.js')>();
  return {
    ...actual,
    maybeResizeAndDownsampleImageBuffer: vi.fn(),
    readImageWithMediaLimits: vi.fn(),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('deferred pasted images', () => {
  // 【補足】貼り付け直後の先行準備がまだ終わらないうちに送信された場合、同じ preparationId の準備処理を共有し、
  // ファイルの読み込みは 1 回だけで済むことを確認する。
  // 読み込みを外から解決できる Promise（resolveRead）にして「読み込み中」の状態を作り、
  // vi.waitFor で読み込み開始を待ってから解決させ、先行準備と送信の両方が同じ結果を得ることを見る。
  it('shares paste-time preparation with an immediate submission', async () => {
    let resolveRead:
      | ((value: Awaited<ReturnType<typeof readImageWithMediaLimits>>) => void)
      | undefined;
    vi.mocked(readImageWithMediaLimits).mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const image = {
      id: 1,
      type: 'image' as const,
      content: '',
      filename: 'photo.png',
      sourcePath: '/pictures/photo.png',
      preparationId: 'preparation-1',
    };

    const prewarmPromise = preparePastedImage(image);
    const submissionPromise = materializePastedContents({ 1: image });

    await vi.waitFor(() => {
      expect(readImageWithMediaLimits).toHaveBeenCalledOnce();
    });
    resolveRead?.({
      base64: Buffer.from('prepared once').toString('base64'),
      mediaType: 'image/png',
      originalSize: 13,
      dimensions: {
        originalWidth: 1200,
        originalHeight: 800,
        displayWidth: 1200,
        displayHeight: 800,
      },
    });

    const [prewarmed, submitted] = await Promise.all([
      prewarmPromise,
      submissionPromise,
    ]);
    expect(prewarmed.content).toBe(
      Buffer.from('prepared once').toString('base64'),
    );
    expect(submitted[1].content).toBe(prewarmed.content);
    expect(readImageWithMediaLimits).toHaveBeenCalledOnce();
  });

  // 【補足】先行準備を共有している送信が中断（AbortController.abort）された場合、共有中の読み込みにも
  // 中断が伝わり（readSignal.aborted）、送信・先行準備の両方が同じ中断理由で失敗することを確認する。
  // 読み込みのモックは signal の 'abort' イベントで reject する、実際の中断可能な I/O を模した実装。
  // 中断が伝わらないと、キャンセル後も大きな画像の読み込みが裏で続いてしまう。
  it('cancels a shared prewarm when submission is aborted', async () => {
    let readSignal: AbortSignal | undefined;
    vi.mocked(readImageWithMediaLimits).mockImplementation(
      (_filePath, _maxBytes, signal) => {
        readSignal = signal;
        return new Promise((_resolve, reject) => {
          const rejectOnAbort = () => reject(signal?.reason);
          if (signal?.aborted) {
            rejectOnAbort();
          } else {
            signal?.addEventListener('abort', rejectOnAbort, { once: true });
          }
        });
      },
    );
    const image = {
      id: 3,
      type: 'image' as const,
      content: '',
      sourcePath: '/pictures/slow.png',
      preparationId: 'preparation-cancelled-on-submit',
    };
    const prewarmResult = preparePastedImage(image).catch((error) => error);

    await vi.waitFor(() => {
      expect(readSignal).toBeDefined();
    });

    const controller = new AbortController();
    const submissionResult = materializePastedContents(
      { 3: image },
      controller.signal,
    ).catch((error) => error);
    const abortReason = new Error('submission cancelled');
    controller.abort(abortReason);

    expect(await submissionResult).toBe(abortReason);
    expect(await prewarmResult).toBe(abortReason);
    expect(readSignal?.aborted).toBe(true);
    expect(readImageWithMediaLimits).toHaveBeenCalledOnce();
  });

  // 【補足】先行準備が完了した直後（準備済みの状態を公開している途中）に送信しても、
  // 読み込みをやり直さず準備済みの結果（isImageContentPrepared: true）を再利用することを確認する。
  it('reuses a completed prewarm while the prepared buffer state is publishing', async () => {
    vi.mocked(readImageWithMediaLimits).mockResolvedValue({
      base64: Buffer.from('prepared').toString('base64'),
      mediaType: 'image/png',
      originalSize: 8,
    });
    const image = {
      id: 2,
      type: 'image' as const,
      content: '',
      sourcePath: '/pictures/fast.png',
      preparationId: 'preparation-publishing',
    };

    await preparePastedImage(image);
    const submitted = await materializePastedContents({ 2: image });

    expect(submitted[2].isImageContentPrepared).toBe(true);
    expect(readImageWithMediaLimits).toHaveBeenCalledOnce();
  });

  // 【補足】ファイルパス（sourcePath）だけを持つ貼り付け画像は、送信の時点で初めて読み込まれ、
  // base64 データ・MIME タイプ・「準備済み」フラグが埋められることを確認する（元の sourcePath も残る）。
  it('materializes a local path only at the submission boundary', async () => {
    vi.mocked(readImageWithMediaLimits).mockResolvedValue({
      base64: Buffer.from('prepared').toString('base64'),
      mediaType: 'image/jpeg',
      originalSize: 123,
      dimensions: {
        originalWidth: 4000,
        originalHeight: 3000,
        displayWidth: 2000,
        displayHeight: 1500,
      },
    });

    const result = await materializePastedContents({
      4: {
        id: 4,
        type: 'image',
        content: '',
        filename: 'photo.jpg',
        sourcePath: '/pictures/photo.jpg',
      },
    });

    expect(readImageWithMediaLimits).toHaveBeenCalledExactlyOnceWith(
      '/pictures/photo.jpg',
      undefined,
      expect.any(AbortSignal),
    );
    expect(result[4]).toMatchObject({
      content: Buffer.from('prepared').toString('base64'),
      mediaType: 'image/jpeg',
      isImageContentPrepared: true,
      sourcePath: '/pictures/photo.jpg',
    });
  });

  // 【補足】readImageWithMediaLimits で読み込んだ時点でリサイズ済みなので、processPastedImages() が
  // 改めて maybeResizeAndDownsampleImageBuffer でリサイズしないことを確認する（無駄な処理と画質劣化を防ぐ）。
  it('does not resize a materialized image a second time', async () => {
    const preparedBytes = Buffer.from('prepared image bytes');
    vi.mocked(readImageWithMediaLimits).mockResolvedValue({
      base64: preparedBytes.toString('base64'),
      mediaType: 'image/png',
      originalSize: preparedBytes.length,
      dimensions: {
        originalWidth: 6000,
        originalHeight: 4000,
        displayWidth: 2000,
        displayHeight: 1333,
      },
    });
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const result = await processPastedImages(
        {
          0: {
            id: 0,
            type: 'image',
            content: '',
            filename: 'clipboard.png',
            sourcePath: '/tmp/clipboard.png',
          },
        },
        outputDir,
        undefined,
        undefined,
        {},
      );

      expect(readImageWithMediaLimits).toHaveBeenCalledOnce();
      expect(maybeResizeAndDownsampleImageBuffer).not.toHaveBeenCalled();
      expect(result.imageContentBlocks).toEqual([
        {
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: preparedBytes.toString('base64'),
          },
        },
      ]);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  // 【補足】materializePastedContents() 単体では、読み込み失敗を ImageResizeError（パス付きのメッセージ）として投げる。
  it('surfaces a local-file read failure as an image processing error', async () => {
    vi.mocked(readImageWithMediaLimits).mockRejectedValue(
      new Error('ENOENT'),
    );

    await expect(
      materializePastedContents({
        2: {
          id: 2,
          type: 'image',
          content: '',
          sourcePath: '/missing/image.png',
        },
      }),
    ).rejects.toEqual(
      expect.objectContaining<ImageResizeError>({
        name: 'ImageResizeError',
        message:
          'Unable to read pasted image /missing/image.png: ENOENT',
      }),
    );
  });

  // 【補足】一方 processPastedImages() では、読めない画像（ここでは存在しない Windows のネットワークパス）があっても
  // 送信全体は失敗させず、その画像を degradedImages（格下げされた画像の一覧と理由）に入れて除外する。
  // ユーザーのテキスト入力まで失われないようにするための設計。
  it('degrades an unreadable pasted path instead of failing the submission', async () => {
    vi.mocked(readImageWithMediaLimits).mockRejectedValue(
      new Error("EUNKNOWN: unknown error, open '\\\\share\\image.png'"),
    );
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const result = await processPastedImages(
        {
          1: {
            id: 1,
            type: 'image',
            content: '',
            filename: 'image.png',
            sourcePath: '\\\\nonexistent-server\\share\\image.png',
          },
        },
        outputDir,
        [1],
        undefined,
        {},
      );

      expect(result.imageContentBlocks).toEqual([]);
      expect(result.imagePasteIds).toEqual([]);
      expect(result.degradedImages).toEqual([
        {
          id: 1,
          sourcePath: '\\\\nonexistent-server\\share\\image.png',
          reason:
            "Unable to read pasted image \\\\nonexistent-server\\share\\image.png: " +
            "EUNKNOWN: unknown error, open '\\\\share\\image.png'",
        },
      ]);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  // 【補足】複数の画像のうち 1 枚だけ読めない場合も、読めた画像は通常どおり送信に含めることを確認する。
  it('keeps a readable pasted path when a sibling path degrades', async () => {
    const preparedBytes = Buffer.from('readable image bytes');
    vi.mocked(readImageWithMediaLimits).mockImplementation(
      async (filePath: string) => {
        if (filePath === '/pictures/missing.png') {
          throw new Error('ENOENT: no such file or directory');
        }
        return {
          base64: preparedBytes.toString('base64'),
          mediaType: 'image/png',
          originalSize: preparedBytes.length,
        };
      },
    );
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const result = await processPastedImages(
        {
          1: {
            id: 1,
            type: 'image',
            content: '',
            filename: 'ok.png',
            sourcePath: '/pictures/ok.png',
          },
          2: {
            id: 2,
            type: 'image',
            content: '',
            filename: 'missing.png',
            sourcePath: '/pictures/missing.png',
          },
        },
        outputDir,
        [1, 2],
        undefined,
        {},
      );

      expect(result.imagePasteIds).toEqual([1]);
      expect(result.imageContentBlocks).toHaveLength(1);
      expect(result.degradedImages).toMatchObject([
        { id: 2, sourcePath: '/pictures/missing.png' },
      ]);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  // 【補足】storeImages() は貼り付け画像を「<id>-<ファイル名>」で保存する。既に拡張子があれば重ねて付けず、
  // ファイル名が無ければ「<id>-image.<拡張子>」にする。
  it('archives without duplicating the extension when the filename already has one', async () => {
    // Regression: clipboard images are staged as "clipboard-<ts>.png"; the
    // archive step used to append the detected extension again, producing
    // "0-clipboard-<ts>.png.png".
    //
    // 日本語
    // 回帰テスト: クリップボード画像は "clipboard-<タイムスタンプ>.png" という名前で一時保存されるが、
    // 以前は保存（アーカイブ）時に検出した拡張子をもう一度付けてしまい、
    // "0-clipboard-<タイムスタンプ>.png.png" になっていた。
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const stored = await storeImages(
        {
          0: {
            id: 0,
            type: 'image',
            content: Buffer.from('clipboard bytes').toString('base64'),
            mediaType: 'image/png',
            filename: 'clipboard-1793694656310.png',
          },
          1: {
            id: 1,
            type: 'image',
            content: Buffer.from('other bytes').toString('base64'),
            mediaType: 'image/png',
          },
        },
        outputDir,
      );

      expect(path.basename(stored.get(0)!)).toBe(
        '0-clipboard-1793694656310.png',
      );
      // A filename without an extension still gets one appended.
      // 拡張子の無いファイル名には、引き続き拡張子が付け足される。
      expect(path.basename(stored.get(1)!)).toBe('1-image.png');
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  // 【補足】ファイル名の拡張子（.png）と実際の MIME タイプ（image/jpeg）が食い違う場合は、
  // 実際の形式に合わせて拡張子を置き換える（保存後のファイルを正しく開けるようにするため）。
  it('replaces a misleading filename extension with the detected media type', async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const stored = await storeImages(
        {
          2: {
            id: 2,
            type: 'image',
            content: Buffer.from('jpeg bytes').toString('base64'),
            mediaType: 'image/jpeg',
            filename: 'photo.png',
          },
        },
        outputDir,
      );

      expect(path.basename(stored.get(2)!)).toBe('2-photo.jpeg');
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  // 【補足】旧方式（ファイルパスではなく base64 データを直接持ち、準備済みフラグが無い）の貼り付け画像は、
  // ファイル読み込みをせず、従来どおり maybeResizeAndDownsampleImageBuffer で検証・リサイズして変換する。
  // 戻り値の mediaType 'jpeg' が 'image/jpeg' に正規化されることも確認している。
  it('keeps validating legacy unprepared base64 content', async () => {
    const input = Buffer.from('legacy input');
    const normalized = Buffer.from('normalized');
    vi.mocked(maybeResizeAndDownsampleImageBuffer).mockResolvedValue({
      buffer: normalized,
      mediaType: 'jpeg',
    });
    const outputDir = await mkdtemp(path.join(tmpdir(), 'test-paste-'));

    try {
      const result = await processPastedImages(
        {
          0: {
            id: 0,
            type: 'image',
            content: input.toString('base64'),
            mediaType: 'image/png',
            filename: 'legacy.png',
          },
        },
        outputDir,
        undefined,
        undefined,
        {},
      );

      expect(readImageWithMediaLimits).not.toHaveBeenCalled();
      expect(maybeResizeAndDownsampleImageBuffer).toHaveBeenCalledOnce();
      expect(result.imageContentBlocks[0]).toMatchObject({
        source: {
          mediaType: 'image/jpeg',
          data: normalized.toString('base64'),
        },
      });
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});
