/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリーンショットのサイズ上限（ピクセル数・1 辺の長さ・
// バイト数）と、その検査関数を定義する。呼び出し元は src/playwright/screenshot.ts で、
// 撮影前後に assertScreenshotBudget() で寸法を検査し、エンコード後に MAX_SCREENSHOT_BYTES
// と比較する。大きすぎる画像は MCP / ブリッジ経由でモデルに渡せないため、事前に弾く。
import { BrowserRuntimeError } from './errors.js';

// Keep the worst-case RGBA payload below the MCP/bridge byte ceilings while
// still allowing a full 1920x1080 viewport without changing the 1:1 CSS-pixel
// coordinate contract. Viewport captures keep the whole window for the
// coordinate contract, so their size is bounded by MAX_SCREENSHOT_BYTES
// instead. Clips are caller-sized and keep the single-viewport pixel budget;
// full-page captures follow the page's content height, so they get a larger
// budget bounded by the edge cap — the encoded byte check below stays the
// real post-capture guard.
//
// 日本語
// 最悪ケースの RGBA ペイロードを MCP / ブリッジのバイト上限未満に保ちつつ、
// 1:1 の CSS ピクセル座標契約を変えずに 1920x1080 のビューポート全体を撮れるようにする。
// ビューポート撮影は座標契約のためウィンドウ全体を保つので、サイズは代わりに
// MAX_SCREENSHOT_BYTES で制限される。クリップ（clip）は呼び出し側がサイズを決めるため、
// 1 ビューポート分のピクセル予算を維持する。フルページ撮影はページのコンテンツ高さに従うため、
// 1 辺の上限で抑えたより大きな予算を持つ。エンコード後のバイト数チェックが撮影後の実質的な防御である。
// 【補足】2_097_152 = 2048×1024（約 210 万画素）、16_777_216 = 4096×4096。
// 数値リテラル中の `_` は桁区切り（Java の 1_000_000 と同じ）。
export const MAX_SCREENSHOT_PIXELS = 2_097_152;
export const MAX_SCREENSHOT_EDGE = 8_192;
export const MAX_FULLPAGE_SCREENSHOT_PIXELS = 16_777_216;
// nodeRepl.emitImage() rejects images above 4 MiB (MAX_MODEL_IMAGE_BYTES in
// node-repl), so a larger capture would pass here and be dropped at the
// model boundary with no recovery lever.
//
// 日本語
// nodeRepl.emitImage() は 4 MiB を超える画像を拒否する（node-repl の MAX_MODEL_IMAGE_BYTES）。
// そのため、これより大きな画像はここを通過してもモデルとの境界で捨てられ、
// 回復手段がなくなってしまう。
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

// 【補足】Chrome が返した寸法が有限かつ正の値であることを検証する（NaN や 0 を弾く）。
// context はエラーメッセージ用の撮影種別名（例: viewport / clip / fullPage）。
export function assertScreenshotDimensions(
  width: number,
  height: number,
  context: string,
): void {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new BrowserRuntimeError(
      'OPERATION_FAILED',
      `Chrome returned invalid ${context} screenshot dimensions`,
    );
  }
}

// 【補足】寸法の妥当性に加え、1 辺が MAX_SCREENSHOT_EDGE 以下かつ総ピクセル数が maxPixels
// 以下であることを検査する。超過時は INVALID_ARGUMENT（モデルが viewport / clip を小さくして
// 再試行できる）とし、details に上限値を含める。maxPixels は既定引数（省略時は通常の上限）。
export function assertScreenshotBudget(
  width: number,
  height: number,
  context: string,
  maxPixels = MAX_SCREENSHOT_PIXELS,
): void {
  assertScreenshotDimensions(width, height, context);
  if (
    width > MAX_SCREENSHOT_EDGE ||
    height > MAX_SCREENSHOT_EDGE ||
    width * height > maxPixels
  ) {
    throw new BrowserRuntimeError(
      'INVALID_ARGUMENT',
      `${context} screenshot dimensions ${Math.ceil(width)}x${Math.ceil(height)} exceed the ` +
        `${maxPixels}-pixel capture budget; use a smaller viewport or clip`,
      {
        width,
        height,
        maxPixels,
        maxEdge: MAX_SCREENSHOT_EDGE,
      },
    );
  }
}
