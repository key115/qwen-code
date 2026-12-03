/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: zoom_image ツール（packages/core/src/tools/zoom-image.ts の ZoomImageTool）の
// 単体テスト。本物の画像処理ライブラリ sharp でテスト用画像を生成して一時ディレクトリに書き出し、
// 「指定した正規化座標（0〜1000）の領域が正しく切り出され、拡大されて LLM に返るか」を検証する。
// 主な観点:
// 1. 切り出し位置の正しさ（色分けした 4 象限画像の中心ピクセルの色で判定）
// 2. ファイル不在・ディレクトリ・ソケット・非対応形式・巨大ファイル・アニメーション画像などのエラー分類（ToolErrorType）
// 3. EXIF の向き（orientation）補正、透過の白背景合成、出力サイズの上限、拡大率の上限
// 4. パラメータ検証・.qwenignore・権限判定（read_file と同じ境界）・テレメトリ記録
// 実際の画像処理は packages/core/src/utils/image-view.ts の renderNormalizedImageCrop() が担う。
// sharp が読み込めない環境のテストは zoom-image.sharp-failure.test.ts に分離されている。
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { ToolErrorType } from './tool-error.js';
import { ZoomImageTool } from './zoom-image.js';

// 【補足】テレメトリ送信（logFileOperation）をモック化する。実際の送信を防ぎつつ、
// 最後のテストで「成功時に 1 回だけ呼ばれたか」を検証するために vi.fn() に差し替えている。
vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

/** The whole image as a normalized region. */
// （日本語）画像全体を表す正規化領域。
// 【補足】座標は 0〜1000 に正規化されているので (0,0)-(1000,1000) が画像全体になる。
// `type Region = typeof FULL` は値から型を作る TypeScript の構文（Java には無い）。
// params() はファイルパスと領域をツール引数オブジェクトにまとめるヘルパー（`...region` はスプレッド構文で展開）。
const FULL = { x1: 0, y1: 0, x2: 1000, y2: 1000 };
type Region = typeof FULL;
const params = (file_path: string, region: Region = FULL) => ({
  file_path,
  ...region,
});

/** A solid-colour image to encode and write. */
// （日本語）エンコードして書き出すための単色画像。
// 【補足】sharp の `create` オプションで指定サイズ・指定色の画像を生成する。channels=4 ならアルファ（透過）付き。
const solid = (
  width: number,
  height: number,
  background: string | { r: number; g: number; b: number; alpha: number },
  channels: 3 | 4 = 3,
) => sharp({ create: { width, height, channels, background } });

/** Raw RGB pixels in four quadrants: red, green over blue, yellow. */
// （日本語）4 象限に塗り分けた生の RGB ピクセル列: 左上=赤、右上=緑、左下=青、右下=黄。
// 【補足】英語の "red, green over blue, yellow" は「上段が赤・緑、下段が青・黄」という配置を表す。
// 1 ピクセル 3 バイト（R,G,B）で行優先に並べる。切り出し結果の中心色を見れば、どの象限を切り出したか判定できる。
function quadrants(width: number, height: number) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      const color =
        y < height / 2
          ? x < width / 2
            ? [255, 0, 0]
            : [0, 255, 0]
          : x < width / 2
            ? [0, 0, 255]
            : [255, 255, 0];
      pixels[offset] = color[0]!;
      pixels[offset + 1] = color[1]!;
      pixels[offset + 2] = color[2]!;
    }
  }
  return pixels;
}

/** The bytes of the image part a successful zoom returns. */
// （日本語）ズーム成功時に返される画像 Part のバイト列。
// 【補足】llmContent は [テキスト Part, 画像 Part] の配列なので、2 番目（index 1）の base64 データをデコードする。
// `!` は非 null アサーション（「ここは null/undefined ではない」とコンパイラに伝えるだけで実行時チェックは無い）。
function returnedImage(result: { llmContent: unknown }) {
  const parts = result.llmContent as Array<{ inlineData?: { data: string } }>;
  return Buffer.from(parts[1]!.inlineData!.data, 'base64');
}

/** The first three channels of the returned image's centre pixel. */
// （日本語）返された画像の中心ピクセルの、先頭 3 チャンネル（R,G,B）の値。
// 【補足】raw() で非圧縮のピクセル列に戻し、中心座標のオフセットを計算して 3 バイト取り出す。
async function centerPixel(result: { llmContent: unknown }) {
  const { data, info } = await sharp(returnedImage(result))
    .raw()
    .toBuffer({ resolveWithObject: true });
  const center =
    (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) *
    info.channels;
  return Array.from(data.subarray(center, center + 3));
}

describe('ZoomImageTool', () => {
  let root: string;
  let tool: ZoomImageTool;

  /** Builds and executes a zoom on `zoomTool` (default: the suite's tool). */
  // （日本語）`zoomTool`（既定ではこの describe 共通の tool）でズームを build して execute するヘルパー。
  // 【補足】build() がパラメータ検証を行って Invocation を作り、execute() が実処理を行う 2 段構成。
  const zoom = (file: string, region?: Region, zoomTool = tool) =>
    zoomTool.build(params(file, region)).execute(new AbortController().signal);

  // 【補足】各テストの前に一時ディレクトリを作り、ZoomImageTool に渡す Config を偽オブジェクトで用意する。
  // ツール内部で使われるメソッド（ファイルサービス、作業ディレクトリ、モデルの入力モダリティ、
  // 権限判定で参照されるワークスペース・各種保存ディレクトリ）だけを実装している。
  // getEffectiveInputModalities が { image: true } を返すので「画像入力に対応したモデル」として振る舞う。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'zoom-image-tool-'));
    const config = {
      getFileService: () => new FileDiscoveryService(root),
      getTargetDir: () => root,
      getEffectiveInputModalities: () => ({ image: true }),
      getPlansDir: () => path.join(root, '.plans'),
      getWorkspaceContext: () => createMockWorkspaceContext(root),
      storage: {
        getProjectTempDir: () => path.join(root, '.temp'),
        getProjectDir: () => path.join(root, '.project'),
        getWorkflowRunsDir: () => path.join(root, '.workflow-runs'),
        getUserSkillsDirs: () => [path.join(root, '.skills')],
      },
    } as unknown as Config;
    tool = new ZoomImageTool(config);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】400x400 の 4 象限画像の右上 (500,0)-(1000,500) を切り出すと緑の領域になるはず。
  // 戻り値の形（説明テキスト＋JPEG の inlineData）と、中心ピクセルがほぼ純粋な緑であることを確認する。
  // JPEG は非可逆圧縮なので厳密一致ではなく閾値（<20, >235）で判定している。
  it('returns a magnified crop from the selected normalized region', async () => {
    const imagePath = path.join(root, 'quadrants.png');
    await sharp(quadrants(400, 400), {
      raw: { width: 400, height: 400, channels: 3 },
    })
      .png()
      .toFile(imagePath);

    const result = await zoom(imagePath, { x1: 500, y1: 0, x2: 1000, y2: 500 });

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toEqual([
      {
        text: expect.stringContaining('normalized region (500,0)-(1000,500)'),
      },
      {
        inlineData: {
          mimeType: 'image/jpeg',
          data: expect.any(String),
        },
      },
    ]);

    const [r, g, b] = await centerPixel(result);
    expect(r).toBeLessThan(20);
    expect(g).toBeGreaterThan(235);
    expect(b).toBeLessThan(20);
  });

  // 【補足】存在しないファイルは FILE_NOT_FOUND に分類され、メッセージに "not found" が含まれること。
  it('reports a missing source image as a file error', async () => {
    const result = await zoom(path.join(root, 'missing.png'));

    expect(result.error).toMatchObject({
      type: ToolErrorType.FILE_NOT_FOUND,
    });
    expect(result.llmContent).toMatch(/not found/i);
  });

  // 【補足】ディレクトリを渡した場合、画像デコーダに渡す前に TARGET_IS_DIRECTORY で弾くこと。
  it('rejects a directory instead of passing it to the image decoder', async () => {
    const result = await zoom(root);

    expect(result.error).toMatchObject({
      type: ToolErrorType.TARGET_IS_DIRECTORY,
    });
  });

  // 【補足】UNIX ドメインソケットのような「通常ファイルではないもの」をデコード前に拒否するテスト。
  // Windows では UNIX ソケットのパス作成が前提どおりに動かないため skipIf でスキップする。
  // net.createServer().listen(path) でソケットファイルを作り、finally で必ずサーバーを閉じて後始末する。
  it.skipIf(process.platform === 'win32')(
    'rejects non-regular files before decoding',
    async () => {
      const socketPath = path.join(root, 'image.sock');
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });

      try {
        const result = await zoom(socketPath);

        expect(result.error).toMatchObject({
          type: ToolErrorType.TARGET_NOT_REGULAR_FILE,
        });
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
    },
  );

  // 【補足】画像でないテキストファイルは READ_CONTENT_FAILURE（回復可能なエラー）となり、
  // 対応形式（PNG, JPEG, WebP）がメッセージで案内されること。
  it('rejects unsupported source formats with a recoverable tool error', async () => {
    const textPath = path.join(root, 'notes.txt');
    await fs.writeFile(textPath, 'not an image');

    const result = await zoom(textPath);

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
    expect(result.llmContent).toMatch(/PNG, JPEG, or WebP/i);
  });

  // 【補足】入力上限（100 MB、image-view.ts の IMAGE_MAX_SOURCE_BYTES）を 1 バイト超えるファイルを
  // truncate で（中身を書かずに）作り、読み込み前に FILE_TOO_LARGE で拒否されることを確認する。
  // 巨大ファイルをメモリに読み込んで落ちるのを防ぐための境界テスト。
  it('rejects source files larger than the bounded decode input', async () => {
    const largePath = path.join(root, 'large.png');
    const handle = await fs.open(largePath, 'w');
    await handle.truncate(100 * 1024 * 1024 + 1);
    await handle.close();

    const result = await zoom(largePath);

    expect(result.error).toMatchObject({
      type: ToolErrorType.FILE_TOO_LARGE,
    });
  });

  it('interprets coordinates in the EXIF-oriented image space', async () => {
    // Four distinct quadrants. Orientation 6 rotates the stored image 90deg
    // clockwise for display, moving the stored bottom-left quadrant (blue)
    // into the displayed top-left; a crop that ignores auto-orientation
    // reads the stored top-left (red) instead, so this pins the behavior.
    //
    // 日本語
    // 4 つの異なる象限を持つ画像。EXIF の Orientation 6 は、保存された画像を表示時に時計回りに 90 度回転させる。
    // そのため保存上の左下象限（青）が表示上の左上に来る。自動回転（auto-orientation）を無視して切り出すと
    // 保存上の左上（赤）を読んでしまうので、このテストでその挙動を固定している。
    // 【補足】LLM は「見えている（回転後の）画像」に対して座標を指定するため、座標系を表示上の向きに合わせる必要がある。
    const imagePath = path.join(root, 'oriented.jpg');
    await sharp(quadrants(60, 40), {
      raw: { width: 60, height: 40, channels: 3 },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(imagePath);

    // Displayed (auto-oriented) size is 40x60; select its top-left quadrant.
    // （日本語）表示上（自動回転後）のサイズは 40x60。その左上の象限を選択する。
    const result = await zoom(imagePath, { x1: 0, y1: 0, x2: 500, y2: 500 });

    expect(result.error).toBeUndefined();
    const [r, g, b] = await centerPixel(result);
    expect(r).toBeLessThan(20);
    expect(g).toBeLessThan(20);
    expect(b).toBeGreaterThan(235);
    expect(result.llmContent).toEqual(
      expect.arrayContaining([
        {
          text: expect.stringContaining('Oriented source: 40x60'),
        },
      ]),
    );
  });

  // 【補足】JPEG は透過を持てないため、透明ピクセルは白背景に合成（flatten）してから返すこと。
  // 完全透明の黒画像の中心が白 (255,255,255) になることで確認する。
  it('flattens transparent pixels onto white before returning JPEG', async () => {
    const imagePath = path.join(root, 'transparent.png');
    await solid(20, 20, { r: 0, g: 0, b: 0, alpha: 0 }, 4)
      .png()
      .toFile(imagePath);

    const result = await zoom(imagePath);

    expect(await centerPixel(result)).toEqual([255, 255, 255]);
  });

  // 【補足】出力画像が 3 つの上限内に収まることを検証する（値は image-view.ts の定数）:
  // 1. 長辺 ≤ 1568px（IMAGE_VIEW_MAX_EDGE）
  // 2. 28px 四方のパッチ数 ≤ 1568（IMAGE_VIEW_MAX_PATCHES。視覚モデルの入力トークン量の目安）
  // 3. バイト数 ≤ 9 MB（IMAGE_MAX_OUTPUT_BYTES）
  // 2000x500 の横長画像を全体ズームして、これらが守られていることを確認する。
  it('bounds the returned view by edge, patch, and byte budgets', async () => {
    const imagePath = path.join(root, 'panorama.webp');
    await solid(2000, 500, '#804020').webp().toFile(imagePath);

    const bytes = returnedImage(await zoom(imagePath));
    const metadata = await sharp(bytes).metadata();

    expect(Math.max(metadata.width, metadata.height)).toBeLessThanOrEqual(1568);
    expect(
      Math.ceil(metadata.width / 28) * Math.ceil(metadata.height / 28),
    ).toBeLessThanOrEqual(1568);
    expect(bytes.length).toBeLessThanOrEqual(9 * 1024 * 1024);
  });

  // 【補足】アニメーション画像は 1 フレームだけを黙って返すと誤解を招くため、エラーにすること。
  // 16 進文字列は 1x1 ピクセル・2 フレームの GIF で、これを animated WebP に変換してから入力する。
  // メッセージに "static"（静止画のみ対応）が含まれることを確認する。
  it('rejects animated images instead of silently zooming one frame', async () => {
    const twoFrameGif = Buffer.from(
      '47494638396101000100800000000000ffffff21f90400010000002c000000000100010000020244010021f90400010000002c00000000010001000002024c01003b',
      'hex',
    );
    const imagePath = path.join(root, 'animated.webp');
    await sharp(twoFrameGif, { animated: true }).webp().toFile(imagePath);

    const result = await zoom(imagePath);

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
    expect(result.llmContent).toMatch(/static/i);
  });

  // 【補足】すでに中断（abort）された AbortSignal で実行すると、ファイルを読む前に
  // AbortError で reject されること（ツールエラーではなく中断として上位に伝わる）。
  it('stops before reading when the tool call is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      tool
        .build(params(path.join(root, 'never-read.png')))
        .execute(controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  // 【補足】build() 時点（実行前）のパラメータ検証: 相対パス、x1>=x2、y1>=y2、負の座標をそれぞれ拒否する。
  // 検証エラーは execute ではなく build() の throw として現れる。
  it('rejects invalid paths and normalized regions before execution', () => {
    const image = path.join(root, 'image.png');
    expect(() => tool.build(params('relative.png'))).toThrow(/absolute/i);
    expect(() =>
      tool.build(params(image, { x1: 500, y1: 0, x2: 500, y2: 1000 })),
    ).toThrow(/x1 must be less than x2/i);
    expect(() =>
      tool.build(params(image, { x1: 0, y1: 500, x2: 1000, y2: 500 })),
    ).toThrow(/y1 must be less than y2/i);
    expect(() =>
      tool.build(params(image, { x1: 0, y1: -1, x2: 1000, y2: 1000 })),
    ).toThrow(/>= 0/);
  });

  // 【補足】.qwenignore に一致するファイルは build() の段階で拒否されること（無視設定したファイルをモデルに見せない）。
  it('rejects a path matched by a .qwenignore pattern', async () => {
    await fs.writeFile(path.join(root, '.qwenignore'), 'secret-*.png\n');
    const ignoredPath = path.join(root, 'secret-image.png');
    await solid(20, 20, '#000000').png().toFile(ignoredPath);

    expect(() => tool.build(params(ignoredPath))).toThrow(
      /ignored by .qwenignore pattern/i,
    );
  });

  // 【補足】権限判定が read_file ツールと同じ境界を使うことを確認する（file-read-permission.ts）:
  // - ワークスペース内 → 'allow'（確認なしで許可）
  // - グローバル一時ディレクトリ内の clipboard（貼り付け画像の保存先）→ 'allow'
  // - それ以外の外部パス → 'ask'（ユーザーに確認）
  // あわせて toolLocations() が対象ファイルのパスを返すことも確認する。
  it('uses the read_file path permission boundary', async () => {
    const workspaceInvocation = tool.build(
      params(path.join(root, 'image.png')),
    );
    const clipboardInvocation = tool.build(
      params(path.join(Storage.getGlobalTempDir(), 'clipboard', 'p.png')),
    );
    const externalInvocation = tool.build(
      params(path.join(os.tmpdir(), 'external-image.png')),
    );

    await expect(workspaceInvocation.getDefaultPermission()).resolves.toBe(
      'allow',
    );
    await expect(clipboardInvocation.getDefaultPermission()).resolves.toBe(
      'allow',
    );
    await expect(externalInvocation.getDefaultPermission()).resolves.toBe(
      'ask',
    );
    expect(workspaceInvocation.toolLocations()).toEqual([
      { path: path.join(root, 'image.png') },
    ]);
  });

  // 【補足】メタデータ（ヘッダー）は読めるが本体が途中で切れた PNG を作り、
  // デコード段階での失敗も READ_CONTENT_FAILURE として回復可能に返ることを確認する（例外で落ちない）。
  it('returns a recoverable error when decoding fails after metadata', async () => {
    const complete = await solid(100, 100, '#123456').png().toBuffer();
    const imagePath = path.join(root, 'truncated.png');
    await fs.writeFile(imagePath, complete.subarray(0, complete.length / 2));

    const result = await zoom(imagePath);

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
  });

  // 【補足】画像入力に対応しないモデル（getEffectiveInputModalities が {} を返す）の場合、
  // 画像を返しても無意味なので、明確なメッセージ付きの失敗を返すこと。
  // テスト用に別の Config で ZoomImageTool を作り、zoom() の第 3 引数で渡している。
  it('returns a bounded error when the model does not accept image inputs', async () => {
    const textOnlyConfig = {
      getFileService: () => new FileDiscoveryService(root),
      getTargetDir: () => root,
      getEffectiveInputModalities: () => ({}),
    } as unknown as Config;
    const imagePath = path.join(root, 'gated.png');
    await solid(20, 20, '#000000').png().toFile(imagePath);

    const result = await zoom(
      imagePath,
      FULL,
      new ZoomImageTool(textOnlyConfig),
    );

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
    expect(result.llmContent).toMatch(
      /requires a model that accepts image inputs/i,
    );
  });

  // 【補足】非常に小さな領域を切り出したとき、出力サイズ上限いっぱいまで引き伸ばすのではなく、
  // 拡大率を最大 8 倍（IMAGE_MAX_UPSCALE）に制限すること。過度な拡大はぼやけるだけで情報が増えないため。
  it('caps the upscale factor instead of inflating a tiny crop to the budget', async () => {
    const imagePath = path.join(root, 'tiny-crop.png');
    await solid(400, 400, '#306090').png().toFile(imagePath);

    // Normalized (0,0)-(25,25) of a 400x400 source is a 10x10 pixel crop.
    // （日本語）400x400 の元画像における正規化座標 (0,0)-(25,25) は 10x10 ピクセルの切り出しになる。
    const result = await zoom(imagePath, { x1: 0, y1: 0, x2: 25, y2: 25 });

    expect(result.error).toBeUndefined();
    const metadata = await sharp(returnedImage(result)).metadata();

    // The 8x cap bounds a 10x10 crop to 80x80 rather than the ~1092x1092 the
    // unconstrained visual budget would have produced.
    //
    // 日本語
    // 8 倍の上限により 10x10 の切り出しは 80x80 までに抑えられる。上限が無ければ、
    // 見た目の予算（visual budget）いっぱいの約 1092x1092 まで拡大されていたはず。
    expect(metadata.width).toBeLessThanOrEqual(80);
    expect(metadata.height).toBeLessThanOrEqual(80);
  });

  // 【補足】GIF は sharp ではデコードできるが、このツールの対応形式（PNG/JPEG/WebP）ではない。
  // デコーダ任せにせず、形式チェック（format guard）で拒否されることを確認する。
  it('rejects a sharp-decodable but unsupported format at the format guard', async () => {
    const imagePath = path.join(root, 'static.gif');
    await solid(20, 20, '#ff0000').gif().toFile(imagePath);

    const result = await zoom(imagePath);

    expect(result.error).toMatchObject({
      type: ToolErrorType.READ_CONTENT_FAILURE,
    });
    expect(result.llmContent).toMatch(/PNG, JPEG, or WebP/i);
  });

  // 【補足】ズーム成功時に file_operation テレメトリが 1 回だけ記録され、
  // ツール名 'zoom_image'・操作 'read' が付いていることを確認する。
  // mockClear() で他テストの呼び出し履歴を消してから計測している。
  it('emits a file_operation telemetry event on a successful zoom', async () => {
    const imagePath = path.join(root, 'telemetry.png');
    await solid(40, 40, '#00ff00').png().toFile(imagePath);
    vi.mocked(logFileOperation).mockClear();

    const result = await zoom(imagePath);

    expect(result.error).toBeUndefined();
    expect(logFileOperation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logFileOperation).mock.calls[0]![1]).toMatchObject({
      tool_name: 'zoom_image',
      operation: 'read',
    });
  });
});
