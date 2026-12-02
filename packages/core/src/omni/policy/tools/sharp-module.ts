/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal slice of the sharp module the omni policy tools use, shared by
 * `omni_downsample_image` and `omni_convert_image`.
 *
 * 日本語
 * omni ポリシーツールが使う sharp モジュールの最小限の部分型。
 * `omni_downsample_image` と `omni_convert_image` で共有する。
 *
 * 【補足】このファイルの役割: 画像処理ライブラリ sharp の「使う部分だけ」を自前の型で
 * 宣言し、遅延ロード関数 loadSharp() を提供する。sharp はネイティブバイナリを含む
 * 任意依存（soft dependency）なので、型も実装も直接 import せず、必要時に動的 import する。
 * 主な利用元: downsample-image.ts / convert-image.ts / clip-image.ts（同ディレクトリ）。
 * SharpModule は「呼び出し可能な関数型」で、sharp(path, opts) がメソッドチェーン可能な
 * SharpPipeline（ビルダーパターン）を返す形を表す。
 */
export type SharpModule = (input: string, options?: object) => SharpPipeline;

export interface SharpPipeline {
  rotate(): SharpPipeline;
  timeout(options: { seconds: number }): SharpPipeline;
  resize(options: {
    width: number;
    height: number;
    fit: 'inside' | 'fill';
    withoutEnlargement?: boolean;
  }): SharpPipeline;
  /** Crop a pixel rectangle out of the (post-rotation) image. （（回転適用後の）画像からピクセル矩形を切り出す） */
  extract(options: {
    left: number;
    top: number;
    width: number;
    height: number;
  }): SharpPipeline;
  jpeg(options: { quality: number }): SharpPipeline;
  png(): SharpPipeline;
  webp(options: { quality: number }): SharpPipeline;
  /** Header-derived metadata; `pages` is the frame/page count of
   * multi-frame containers (animated GIF/WebP/APNG) — the tools' second,
   * ffprobe-independent animated-input gate. `orientation` is the EXIF
   * orientation tag (≥ 5 swaps the displayed axes).
   * （ヘッダーから得るメタデータ。`pages` はマルチフレームコンテナ（アニメーション
   * GIF/WebP/APNG）のフレーム/ページ数で、ffprobe に依存しない 2 つ目の
   * 「アニメーション入力か」の判定に使う。`orientation` は EXIF の向きタグで、
   * 5 以上だと表示上の縦横軸が入れ替わる。） */
  metadata(): Promise<{
    pages?: number;
    width?: number;
    height?: number;
    orientation?: number;
  }>;
  toFile(
    outputPath: string,
  ): Promise<{ width: number; height: number; size: number }>;
}

/**
 * Load sharp lazily (decision D9: soft dependency, mirroring the
 * image-view.ts convention). A load failure is an EXECUTION failure of
 * the calling invocation — onFailure semantics take over — never a
 * startup gate.
 *
 * 日本語
 * sharp を遅延ロードする（設計判断 D9: 任意依存。image-view.ts の慣例に合わせる）。
 * ロード失敗は呼び出し中のツール実行の「実行時失敗」として扱い、onFailure の
 * セマンティクスに委ねる。起動時のゲート（sharp が無いと起動できない、等）には決してしない。
 */
export async function loadSharp(): Promise<SharpModule> {
  // sharp is a CJS `export =` module, so the callable is on `.default`
  // at runtime even though NodeNext types collapse that namespace away.
  // sharp は CJS の `export =` モジュールなので、実行時には呼び出し可能な本体が
  // `.default` に載る。NodeNext の型解決ではその名前空間が畳み込まれて見えないが、実体は異なる。
  // 【補足】ESM から CJS を動的 import すると module.exports が default に入る。型と実行時の
  // ズレを埋めるため `as unknown as` で二段キャストしている。
  return ((await import('sharp')) as unknown as { default: SharpModule })
    .default;
}
