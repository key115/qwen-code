/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Patch-grid-aligned resize math and token-budget tiers for omni visual
 * inputs (ported from Qwen-MM-Plugins `shared/image.py`:
 * `smart_resize` / `budget_to_pixels`).
 *
 * Two ideas:
 *
 * 1. **Patch-grid alignment** — the VL encoder consumes images in
 *    fixed-size patches, so a resized image whose dimensions are not a
 *    multiple of the grid wastes (or silently pads) the ragged edge.
 *    `smartResize` snaps both dimensions to a multiple of the grid
 *    factor while keeping the pixel count inside [minPixels, maxPixels]
 *    and the aspect ratio as close to the original as the grid allows.
 *
 * 2. **Token-budget tiers** — policies can speak in billing tokens
 *    instead of pixels: a tier maps to a token count, a token covers
 *    `factor²` pixels, so the tier becomes a maxPixels budget. This is
 *    the lever the degradation ladder was missing (omni 实测: 480p/10fps
 *    降不了计费 token — the metered unit is pixels×frames, and only a
 *    pixel budget addresses it). The estimator side of the same story
 *    lives in `estimation.ts` (raw-resource-v1), whose conservative
 *    2048 px/token bound deliberately differs from this module's
 *    factor² px/token — estimation over-guesses cost to stay safe,
 *    budgeting targets an exact metered grid.
 *
 * 日本語
 * omni の視覚入力向けの、パッチグリッドに揃えたリサイズ計算とトークン予算の段階（tier）
 * （Qwen-MM-Plugins の `shared/image.py` の `smart_resize` / `budget_to_pixels` を移植）。
 *
 * 2 つの考え方:
 *
 * 1. **パッチグリッドへの整列** — VL（Vision-Language）エンコーダは画像を固定サイズの
 *    パッチ単位で取り込むので、リサイズ後の寸法がグリッドの倍数でないと、端の半端な部分が
 *    無駄になる（または黙ってパディングされる）。`smartResize` は両辺をグリッド係数の倍数に
 *    スナップしつつ、画素数を [minPixels, maxPixels] に収め、アスペクト比もグリッドが
 *    許す範囲で元に近く保つ。
 *
 * 2. **トークン予算の段階** — ポリシーは画素数ではなく課金トークンで指定できる: 段階は
 *    トークン数に対応し、1 トークンは `factor²` 画素を覆うので、段階は maxPixels の予算に
 *    なる。これは劣化ラダーに欠けていたレバーである（omni 实测（実測）: 480p/10fps では
 *    課金トークンを減らせない — 課金単位は 画素×フレーム であり、画素予算だけがそれに効く）。
 *    同じ話の推定側は `estimation.ts`（raw-resource-v1）にあり、その保守的な
 *    2048 画素/トークンという見積もりは、このモジュールの factor² 画素/トークンと意図的に
 *    異なる — 推定は安全側に倒すためコストを多めに見積もり、予算指定は課金される正確な
 *    グリッドを狙う。
 */

// 【補足】このファイルの役割: 上記のとおり純粋な計算関数だけを提供する（I/O なし）。
// 利用元: policy/tools/downsample-image.ts（画像のトークン予算モード）、
// policy/tools/extract-keyframes.ts（動画フレームのトークン予算）。

/** Model patch grid: one visual token covers a factor×factor pixel cell
 * (Qwen-VL family: 14px patch × 2×2 merge = 28).
 * （モデルのパッチグリッド: 1 つの視覚トークンが factor×factor 画素のセルを覆う
 * （Qwen-VL 系: 14px パッチ × 2×2 マージ = 28）。） */
export const OMNI_PATCH_GRID_FACTOR = 28;

/** Image token budgets per tier (design/插件惯例: 256/1024/2048). （段階ごとの画像トークン予算（設計/プラグインの慣例）） */
export const IMAGE_TOKEN_BUDGET_TIERS = {
  small: 256,
  normal: 1024,
  large: 2048,
} as const;

/** Per-FRAME token budgets for video frame extraction (80/256/1024). （動画フレーム抽出用の「1 フレームあたり」のトークン予算） */
export const VIDEO_FRAME_TOKEN_BUDGET_TIERS = {
  small: 80,
  normal: 256,
  large: 1024,
} as const;

export type TokenBudgetTier = 'small' | 'normal' | 'large';

/** Pixels one token covers at the given patch-grid factor. （指定したパッチグリッド係数で 1 トークンが覆う画素数） */
export function pixelsPerToken(
  factor: number = OMNI_PATCH_GRID_FACTOR,
): number {
  return factor * factor;
}

/** Map a budget tier to its pixel budget (`tokens × factor²`), the
 * plugin's `budget_to_pixels`. Unknown tiers fall back to 'normal'.
 * （予算の段階を画素予算（`トークン数 × factor²`）に対応付ける。プラグインの
 * `budget_to_pixels` に相当。未知の段階は 'normal' にフォールバックする。）
 * 【補足】例: normal(1024) × 28² = 802,816 画素（約 896×896）。 */
export function tokenBudgetToPixels(
  tier: TokenBudgetTier,
  tiers: Record<TokenBudgetTier, number>,
  factor: number = OMNI_PATCH_GRID_FACTOR,
): number {
  const tokens = tiers[tier] ?? tiers.normal;
  return tokens * pixelsPerToken(factor);
}

export interface SmartResizeOptions {
  /** Lower pixel-count bound (small inputs are UPSAMPLED to it). （画素数の下限。小さい入力はこれまで「拡大」される） */
  minPixels?: number;
  /** Upper pixel-count bound. （画素数の上限） */
  maxPixels?: number;
  /** Patch-grid factor both dimensions snap to. （両辺をスナップさせるパッチグリッド係数） */
  factor?: number;
}

/**
 * Resize (width, height) into [minPixels, maxPixels] total pixel count,
 * snapped to multiples of the patch-grid factor. Pure function — the
 * caller applies the result with sharp/ffmpeg.
 *
 * Mirrors the plugin's `smart_resize`: upscale first when below
 * minPixels, downscale when above maxPixels, then snap both dimensions
 * to the grid (never below one cell). If grid rounding crosses maxPixels,
 * shrink one cell at a time while preserving the closest aspect ratio.
 *
 * 日本語
 * (width, height) を総画素数 [minPixels, maxPixels] に収まるようリサイズし、パッチグリッド
 * 係数の倍数にスナップする。純粋関数 — 結果の適用は呼び出し元が sharp/ffmpeg で行う。
 *
 * プラグインの `smart_resize` と同じ手順: minPixels 未満ならまず拡大し、maxPixels 超なら
 * 縮小し、その後両辺をグリッドにスナップする（1 セル未満にはしない）。グリッドへの丸めで
 * maxPixels を超えた場合は、最も近いアスペクト比を保ちながら 1 セルずつ縮める。
 *
 * 【補足】例: 1920×1080, maxPixels=802816（normal）, factor=28 →
 * 縮小率 sqrt(802816/2073600)≈0.622 → 1194×672 → 28 の倍数に丸めて 1204×672
 * （= 809,088 > 上限）→ アスペクト比の誤差が小さい方（幅）を 1 セル削って 1176×672 になる。
 */
export function smartResize(
  width: number,
  height: number,
  options: SmartResizeOptions = {},
): { width: number; height: number } {
  const factor = options.factor ?? OMNI_PATCH_GRID_FACTOR;
  const minPixels = options.minPixels ?? 0;
  let maxPixels = options.maxPixels ?? Number.POSITIVE_INFINITY;
  if (minPixels > maxPixels) {
    // Degenerate configuration: clamp rather than oscillate.
    // 退化した設定（下限 > 上限）: 拡大と縮小を行き来させず、上限を下限に合わせる。
    maxPixels = minPixels;
  }
  let w = width;
  let h = height;
  const pixels = w * h;
  if (pixels < minPixels) {
    const scale = Math.sqrt(minPixels / pixels);
    w = Math.floor(w * scale);
    h = Math.floor(h * scale);
  }
  if (w * h > maxPixels) {
    const scale = Math.sqrt(maxPixels / (w * h));
    w = Math.floor(w * scale);
    h = Math.floor(h * scale);
  }
  w = Math.max(factor, Math.round(w / factor) * factor);
  h = Math.max(factor, Math.round(h / factor) * factor);
  const aspectRatio = width / height;
  // 【補足】丸めで上限を超えた場合の調整ループ。片方の辺が 1 セルなら他方を削り、両方削れるなら
  // 「削った後のアスペクト比が元に近い方」を 1 セル削る。
  while (w * h > maxPixels && (w > factor || h > factor)) {
    if (w === factor) {
      h -= factor;
      continue;
    }
    if (h === factor) {
      w -= factor;
      continue;
    }
    const widthError = Math.abs((w - factor) / h / aspectRatio - 1);
    const heightError = Math.abs(w / (h - factor) / aspectRatio - 1);
    if (widthError <= heightError) {
      w -= factor;
    } else {
      h -= factor;
    }
  }
  return { width: w, height: h };
}

/**
 * Target dimensions for an image under a token-budget tier: the tier's
 * pixel budget as maxPixels, the SMALLEST tier's budget as minPixels
 * (the plugin's IMAGE_MIN_PIXELS convention — tiny images are upsampled
 * onto the grid instead of billing a fraction of a cell), snapped to
 * the grid.
 *
 * 日本語
 * トークン予算の段階のもとでの画像の目標寸法: その段階の画素予算を maxPixels に、
 * 「最小」段階の予算を minPixels にし（プラグインの IMAGE_MIN_PIXELS の慣例 — 小さな画像は
 * セルの一部分だけ課金されるのではなくグリッド上へ拡大される）、グリッドにスナップする。
 */
export function imageDimensionsForTokenBudget(
  width: number,
  height: number,
  tier: TokenBudgetTier,
): { width: number; height: number; budgetPixels: number } {
  const budgetPixels = tokenBudgetToPixels(tier, IMAGE_TOKEN_BUDGET_TIERS);
  const minPixels = tokenBudgetToPixels('small', IMAGE_TOKEN_BUDGET_TIERS);
  return {
    ...smartResize(width, height, { minPixels, maxPixels: budgetPixels }),
    budgetPixels,
  };
}

/** Per-frame target dimensions for a video frame under a token-budget
 * tier (same convention as {@link imageDimensionsForTokenBudget} with
 * the video tiers).
 * （トークン予算の段階のもとでの動画フレーム 1 枚あたりの目標寸法
 * （{@link imageDimensionsForTokenBudget} と同じ慣例を動画用の段階で適用）。） */
export function videoFrameDimensionsForTokenBudget(
  width: number,
  height: number,
  tier: TokenBudgetTier,
): { width: number; height: number; budgetPixels: number } {
  const budgetPixels = tokenBudgetToPixels(
    tier,
    VIDEO_FRAME_TOKEN_BUDGET_TIERS,
  );
  const minPixels = tokenBudgetToPixels(
    'small',
    VIDEO_FRAME_TOKEN_BUDGET_TIERS,
  );
  return {
    ...smartResize(width, height, { minPixels, maxPixels: budgetPixels }),
    budgetPixels,
  };
}
