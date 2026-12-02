/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画像ファイル（PNG / JPEG / WebP）を LLM に渡すために、
// 画像処理ライブラリ sharp で「視覚的な予算（visual budget）」内に縮小・切り出しして JPEG に再エンコードする。
// - 全体表示: renderImageOverview()（./fileUtils.ts 経由で read_file ツールが使う）。
// - 部分拡大: renderNormalizedImageCrop()（packages/core/src/tools/zoom-image.ts の画像ズームツール）。
// - メモリ上の画像: boundImageBuffer()（packages/core/src/tools/mcp-tool.ts で MCP ツール結果の画像を縮小）。
// - sharp はネイティブモジュールで環境によって読み込めないことがあるため、動的 import し、失敗時は
//   ImageViewError('renderer_unavailable') として回復可能なエラーにする。
// - 失敗は ImageViewError（code 付き）で表し、呼び出し側が code ごとにメッセージや挙動を変えられる。
import fs from 'node:fs/promises';
import type { Metadata, SharpConstructor } from 'sharp';
import { sniffFileKind } from './binary-content.js';

// 【補足】視覚的な予算と出力設定の定数:
// - IMAGE_VIEW_MAX_EDGE: 出力画像の長辺の最大ピクセル数。
// - IMAGE_VIEW_MAX_PATCHES / IMAGE_PATCH_SIZE: 28px 四方の「パッチ」に分割したときの最大パッチ数。
//   【推測】視覚言語モデルが画像を 28px 単位のパッチ（トークン）に分割して扱うことに合わせた上限で、
//   画像 1 枚が消費するトークン数を抑える目的。
// - IMAGE_MAX_UPSCALE: 切り出し（ズーム）時に許す最大拡大率。IMAGE_JPEG_QUALITY: 出力 JPEG の品質。
// - IMAGE_MAX_SOURCE_BYTES: 入力画像の最大サイズ（100 MB）。IMAGE_MAX_OUTPUT_BYTES: 出力の最大サイズ（9 MB）。
const IMAGE_VIEW_MAX_EDGE = 1568;
const IMAGE_VIEW_MAX_PATCHES = 1568;
const IMAGE_PATCH_SIZE = 28;
const IMAGE_MAX_UPSCALE = 8;
const IMAGE_JPEG_QUALITY = 92;
export const IMAGE_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const IMAGE_MAX_OUTPUT_BYTES = 9 * 1024 * 1024;
const SUPPORTED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp']);
// The mime projection of SUPPORTED_IMAGE_FORMATS: edit the two together.
// SUPPORTED_IMAGE_FORMATS を MIME タイプで表したもの。2 つは必ず一緒に編集すること。
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

// 【補足】0〜1000 に正規化した座標で表す矩形領域（左上 x1,y1 〜 右下 x2,y2）。
// 画像の実ピクセルサイズに依存せず LLM が領域を指定できるようにするためのもの（renderNormalizedImageCrop で使用）。
export interface NormalizedRegion {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

// 【補足】レンダリング結果。bytes は常に JPEG。source* は元画像（向き補正後）のサイズ、
// selected* は切り出した領域のサイズ、output* は出力画像のサイズ。
export interface ImageView {
  bytes: Buffer;
  mimeType: 'image/jpeg';
  sourceWidth: number;
  sourceHeight: number;
  selectedWidth: number;
  selectedHeight: number;
  outputWidth: number;
  outputHeight: number;
}

interface ImageSize {
  width: number;
  height: number;
}

// 【補足】検証済みの入力画像（元のバイト列、sharp が読んだメタデータ、読み込み済みの sharp 関数）。
interface PreparedImage {
  bytes: Buffer;
  metadata: Metadata;
  sharp: SharpConstructor;
}

// 【補足】ImageViewError の種類。文字列リテラルのユニオン型で、Java の enum に相当する役割。
export type ImageViewErrorCode =
  | 'renderer_unavailable'
  | 'file_not_found'
  | 'target_is_directory'
  | 'target_not_regular_file'
  | 'source_too_large'
  | 'unsupported_image'
  | 'animated_image'
  | 'decode_failed'
  | 'output_too_large';

// 【補足】`readonly code` はコンストラクタ引数に修飾子を付けた「パラメータプロパティ」で、
// 宣言と同時に読み取り専用の公開フィールド code が作られる。
export class ImageViewError extends Error {
  constructor(
    readonly code: ImageViewErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The metadata fields `orientedSize` depends on.
 *
 * sharp >= 0.34 always provides them, but older releases that may still be
 * installed for compatibility with legacy hosts (for example sharp 0.32.x,
 * the last series whose prebuilt libvips loads on glibc 2.17 systems such
 * as AliOS 7) omit `autoOrient`, so it is optional here even though sharp's
 * current type declarations mark it as required.
 *
 * 日本語
 * `orientedSize` が依存するメタデータのフィールド。
 *
 * sharp 0.34 以上は常にこれらを提供する。しかし古いホストとの互換性のために今もインストールされ得る
 * 古いリリース（例えば sharp 0.32.x。AliOS 7 のような glibc 2.17 のシステムでビルド済み libvips が
 * 読み込める最後の系列）は `autoOrient` を含まない。そのため、sharp の現在の型宣言では必須とされていても、
 * ここでは省略可能にしている。
 */
export interface OrientableMetadata {
  width?: number;
  height?: number;
  orientation?: number;
  autoOrient?: ImageSize;
}

/**
 * Computes the size of the image after applying EXIF orientation.
 *
 * Prefers `metadata.autoOrient` (sharp >= 0.34). When that field is
 * missing (sharp < 0.34), derives the oriented size from the stored
 * dimensions and the EXIF orientation tag instead: orientations 5-8 swap
 * the stored axes.
 *
 * 日本語
 * EXIF の向き（orientation）を適用した後の画像サイズを計算する。
 *
 * `metadata.autoOrient`（sharp 0.34 以上）を優先する。そのフィールドが無い場合（sharp 0.34 未満）は、
 * 保存されている寸法と EXIF の向きタグから向き補正後のサイズを導く。向き 5〜8 は保存された縦横を入れ替える
 * （90 度／270 度の回転を伴うため）。
 */
export function orientedSize(metadata: OrientableMetadata): ImageSize {
  const autoOrient = metadata.autoOrient;
  if (autoOrient) {
    return { width: autoOrient.width, height: autoOrient.height };
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const orientation = metadata.orientation ?? 0;
  return orientation >= 5 && orientation <= 8
    ? { width: height, height: width }
    : { width, height };
}

// 【補足】サイズが視覚的な予算（長辺の上限とパッチ数の上限）に収まるか判定する。
// 引数の `{ width, height }` は分割代入による引数受け取り。
function fitsVisualBudget({ width, height }: ImageSize): boolean {
  return (
    width <= IMAGE_VIEW_MAX_EDGE &&
    height <= IMAGE_VIEW_MAX_EDGE &&
    Math.ceil(width / IMAGE_PATCH_SIZE) *
      Math.ceil(height / IMAGE_PATCH_SIZE) <=
      IMAGE_VIEW_MAX_PATCHES
  );
}

// 【補足】縦横比を保ったまま、視覚的な予算に収まる最大の出力サイズを二分探索で求める。
// 長辺の候補を 1〜maxLongEdge（IMAGE_VIEW_MAX_EDGE と「元の長辺 × maxUpscale」の小さい方）で探索し、
// fitsVisualBudget() を満たす最大の長辺を採用する。maxUpscale=1 なら拡大しない（縮小のみ）。
function boundedSize(
  width: number,
  height: number,
  maxUpscale: number,
): ImageSize {
  const widthIsLongEdge = width >= height;
  const maxLongEdge = Math.min(
    IMAGE_VIEW_MAX_EDGE,
    Math.max(width, height) * maxUpscale,
  );
  let low = 1;
  let high = maxLongEdge;
  let best: ImageSize = { width: 1, height: 1 };

  while (low <= high) {
    const longEdge = Math.floor((low + high) / 2);
    const candidate = widthIsLongEdge
      ? {
          width: longEdge,
          height: Math.max(1, Math.round((height / width) * longEdge)),
        }
      : {
          width: Math.max(1, Math.round((width / height) * longEdge)),
          height: longEdge,
        };
    if (fitsVisualBudget(candidate)) {
      best = candidate;
      low = longEdge + 1;
    } else {
      high = longEdge - 1;
    }
  }

  return best;
}

// 【補足】sharp を動的 import する。ネイティブバイナリが無い環境では import が失敗するので、
// 回復可能な ImageViewError('renderer_unavailable') に変換する。
async function loadSharp(): Promise<SharpConstructor> {
  let sharp: SharpConstructor;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    throw new ImageViewError(
      'renderer_unavailable',
      'Image rendering is unavailable because the "sharp" image module could not be loaded.',
    );
  }
  return sharp;
}

// 【補足】ファイルパスから画像を読み込む前段の検証。存在・ディレクトリ・通常ファイル・サイズ上限を確認し、
// 読み込んだバイト列を prepareImageBuffer() に渡す。
async function prepareImage(
  filePath: string,
  signal: AbortSignal,
): Promise<PreparedImage> {
  signal.throwIfAborted();
  // Load the renderer before any file-level check: an unavailable sharp keeps
  // priority over `file_not_found`, so a host without the native binary still
  // reports the recoverable error (zoom-image.sharp-failure.test.ts).
  //
  // 日本語
  // ファイル単位のチェックより前にレンダラーを読み込む。sharp が使えないことを `file_not_found` より
  // 優先させ、ネイティブバイナリの無いホストでも回復可能なエラーが報告されるようにする
  // （zoom-image.sharp-failure.test.ts で検証）。
  await loadSharp();

  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ImageViewError(
        'file_not_found',
        `Image file not found: ${filePath}`,
      );
    }
    throw error;
  }
  if (stats.isDirectory()) {
    throw new ImageViewError(
      'target_is_directory',
      `Image path is a directory: ${filePath}`,
    );
  }
  if (!stats.isFile()) {
    throw new ImageViewError(
      'target_not_regular_file',
      `Image path is not a regular file: ${filePath}`,
    );
  }
  if (stats.size > IMAGE_MAX_SOURCE_BYTES) {
    throw new ImageViewError(
      'source_too_large',
      `Image file exceeds the 100 MB source limit: ${filePath}`,
    );
  }

  return prepareImageBuffer(
    await fs.readFile(filePath, { signal }),
    filePath,
    signal,
  );
}

// 【補足】メモリ上の画像バイト列を検証する。sharp でメタデータを読み、対応形式（jpeg/png/webp）か、
// アニメーション（複数ページ）でないかを確認する。limitInputPixels: true は巨大ピクセル数の画像による
// メモリ枯渇（いわゆる decompression bomb）を防ぐ sharp の安全装置。
async function prepareImageBuffer(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
): Promise<PreparedImage> {
  signal.throwIfAborted();
  const sharp = await loadSharp();
  if (bytes.length > IMAGE_MAX_SOURCE_BYTES) {
    throw new ImageViewError(
      'source_too_large',
      `Image exceeds the 100 MB source limit: ${label}`,
    );
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(bytes, {
      failOn: 'error',
      limitInputPixels: true,
    }).metadata();
  } catch {
    signal.throwIfAborted();
    throw new ImageViewError(
      'decode_failed',
      `Failed to decode image (may be corrupt or not a static PNG, JPEG, or WebP): ${label}`,
    );
  }
  signal.throwIfAborted();

  if (!SUPPORTED_IMAGE_FORMATS.has(metadata.format)) {
    throw new ImageViewError(
      'unsupported_image',
      `Unsupported image. Expected a static PNG, JPEG, or WebP image: ${label}`,
    );
  }
  if ((metadata.pages ?? 1) > 1) {
    throw new ImageViewError(
      'animated_image',
      `Only static images are supported: ${label}`,
    );
  }

  return { bytes, metadata, sharp };
}

// 【補足】実際のレンダリング処理。sharp のメソッドチェーンで次の順に処理する:
// 1) rotate(): EXIF の向きを適用 2) extract(): 指定領域を切り出し 3) resize(): 出力サイズへ
// Lanczos3 で拡縮 4) flatten(): 透過部分を白背景で塗りつぶす（JPEG は透過を持てないため）
// 5) jpeg(): 品質 92・色差間引きなし（4:4:4）でエンコード。出力が 9 MB を超えたらエラー。
async function renderImageView(
  label: string,
  prepared: PreparedImage,
  selection: { left: number; top: number; width: number; height: number },
  outputSize: ImageSize,
  signal: AbortSignal,
): Promise<ImageView> {
  const { bytes, metadata, sharp } = prepared;
  const sourceSize = orientedSize(metadata);
  let output: Buffer;
  try {
    // `.rotate()` without an angle applies the EXIF orientation on every
    // supported sharp release, including sharp < 0.33 where the
    // `autoOrient` constructor option does not exist yet.
    //
    // 日本語
    // 角度なしの `.rotate()` は、サポートするすべての sharp のリリースで EXIF の向きを適用する。
    // `autoOrient` コンストラクタオプションがまだ存在しない sharp 0.33 未満でも同様。
    output = await sharp(bytes, {
      failOn: 'error',
      limitInputPixels: true,
    })
      .rotate()
      .extract(selection)
      .resize(outputSize.width, outputSize.height, {
        fit: 'fill',
        kernel: sharp.kernel.lanczos3,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({
        quality: IMAGE_JPEG_QUALITY,
        chromaSubsampling: '4:4:4',
      })
      .toBuffer();
  } catch {
    signal.throwIfAborted();
    throw new ImageViewError(
      'decode_failed',
      `Failed to render image overview: ${label}`,
    );
  }
  signal.throwIfAborted();
  if (output.length > IMAGE_MAX_OUTPUT_BYTES) {
    throw new ImageViewError(
      'output_too_large',
      `Rendered image exceeds the 9 MB output limit: ${label}`,
    );
  }

  return {
    bytes: output,
    mimeType: 'image/jpeg',
    sourceWidth: sourceSize.width,
    sourceHeight: sourceSize.height,
    selectedWidth: selection.width,
    selectedHeight: selection.height,
    outputWidth: outputSize.width,
    outputHeight: outputSize.height,
  };
}

/**
 * Render the whole (oriented) frame under the shared visual budget. Both the
 * file and the in-memory entry point below use it, so `read_file` and an MCP
 * tool result cannot drift apart on overview geometry.
 *
 * 日本語
 * 向き補正後のフレーム全体を、共通の視覚的な予算の下でレンダリングする。ファイル用と下の
 * メモリ上の画像用の両方の入口がこれを使うので、`read_file` と MCP ツール結果で全体表示の
 * 寸法の決め方がずれることはない。
 */
async function renderFullFrameView(
  label: string,
  prepared: PreparedImage,
  signal: AbortSignal,
): Promise<ImageView> {
  const { width: sourceWidth, height: sourceHeight } = orientedSize(
    prepared.metadata,
  );
  return renderImageView(
    label,
    prepared,
    { left: 0, top: 0, width: sourceWidth, height: sourceHeight },
    boundedSize(sourceWidth, sourceHeight, 1),
    signal,
  );
}

/**
 * The mime of an image the renderer can bound, read from its magic bytes
 * (the first 12 are enough), or null. Callers decide from this rather than
 * from a declared label, which can be missing, mis-cased or simply wrong.
 *
 * 日本語
 * レンダラーが縮小処理できる画像の MIME タイプを、マジックバイト（先頭 12 バイトで十分）から読み取って
 * 返す。該当しなければ null。呼び出し側は宣言されたラベル（MIME タイプ）ではなくこれで判断する。
 * ラベルは欠けていたり、大文字小文字が違ったり、単に間違っていたりするため。
 */
export function sniffBoundableImageMime(header: Buffer): string | null {
  const kind = sniffFileKind(header, '', '', '');
  return kind.magicMatched && SUPPORTED_IMAGE_MIME_TYPES.has(kind.mimeType)
    ? kind.mimeType
    : null;
}

/**
 * Bound an in-memory image (an MCP tool result, say) to the same visual budget
 * `read_file` applies. Returns null when the image already fits, so small
 * images keep their original bytes, format and alpha channel.
 *
 * `maxBytes` is the caller's inline byte ceiling. Fitting the visual budget
 * says nothing about file size — a 1200x800 PNG carrying a large ancillary
 * chunk fits the geometry and still outweighs the ceiling — so a caller that
 * would otherwise drop the part passes its ceiling here and gets a re-encode
 * instead. Omit it to keep "fits" purely visual, as `read_file` does.
 *
 * 日本語
 * メモリ上の画像（例えば MCP ツールの結果）を、`read_file` が適用するのと同じ視覚的な予算に収める。
 * 画像がすでに収まっている場合は null を返すので、小さな画像は元のバイト列・形式・アルファチャンネルを保つ。
 *
 * `maxBytes` は呼び出し側のインライン添付のバイト上限。視覚的な予算に収まることはファイルサイズについて
 * 何も保証しない（大きな付随チャンクを持つ 1200x800 の PNG は寸法的には収まっても上限を超える）。
 * そのため、そうでなければその部分を捨てることになる呼び出し側は、ここに上限を渡して代わりに
 * 再エンコードしてもらう。省略すると、`read_file` と同様に「収まる」の判定は純粋に視覚的なものになる。
 */
export async function boundImageBuffer(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<ImageView | null> {
  const prepared = await prepareImageBuffer(bytes, label, signal);
  if (
    fitsVisualBudget(orientedSize(prepared.metadata)) &&
    (maxBytes === undefined || prepared.bytes.length <= maxBytes)
  ) {
    return null;
  }
  return renderFullFrameView(label, prepared, signal);
}

// 【補足】ファイルパスの画像の全体表示を作る（常に再エンコードする）。./fileUtils.ts から呼ばれる。
export async function renderImageOverview(
  filePath: string,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImage(filePath, signal);
  return renderFullFrameView(filePath, prepared, signal);
}

// 【補足】メモリ上の画像の全体表示を作る（常に再エンコードする）。./fileUtils.ts から呼ばれる。
export async function renderImageBufferOverview(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImageBuffer(bytes, label, signal);
  return renderFullFrameView(label, prepared, signal);
}

// 【補足】正規化座標（0〜1000）で指定した領域を切り出し、最大 IMAGE_MAX_UPSCALE 倍まで拡大して返す。
// packages/core/src/tools/zoom-image.ts（画像の一部を拡大して見るツール）から呼ばれる。
// 座標はピクセルに変換後、少なくとも 1px の幅・高さを持ち、画像内に収まるようクランプされる。
export async function renderNormalizedImageCrop(
  filePath: string,
  region: NormalizedRegion,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImage(filePath, signal);
  const { width: sourceWidth, height: sourceHeight } = orientedSize(
    prepared.metadata,
  );
  const left = Math.min(
    sourceWidth - 1,
    Math.max(0, Math.floor((region.x1 / 1000) * sourceWidth)),
  );
  const top = Math.min(
    sourceHeight - 1,
    Math.max(0, Math.floor((region.y1 / 1000) * sourceHeight)),
  );
  const right = Math.min(
    sourceWidth,
    Math.max(left + 1, Math.ceil((region.x2 / 1000) * sourceWidth)),
  );
  const bottom = Math.min(
    sourceHeight,
    Math.max(top + 1, Math.ceil((region.y2 / 1000) * sourceHeight)),
  );
  const selectedWidth = right - left;
  const selectedHeight = bottom - top;
  const outputSize = boundedSize(
    selectedWidth,
    selectedHeight,
    IMAGE_MAX_UPSCALE,
  );

  return renderImageView(
    filePath,
    prepared,
    { left, top, width: selectedWidth, height: selectedHeight },
    outputSize,
    signal,
  );
}
