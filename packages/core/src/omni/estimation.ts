/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認識済みメディア（画像・音声・動画）のメタデータから、
// 「そのまま（生リソースとして）モデルに送った場合のトークン数」を見積もる。
// 主な呼び出し元:
//   - packages/core/src/omni/guard.ts（転送ガード: 大きすぎる入力を事前に弾く）
//   - packages/core/src/omni/policy/orchestrator.ts（縮小・分割などのポリシー判断）
//   - packages/core/src/omni/index.ts（認識結果に estimate を添付）
// 見積もりは保守的な上限値であり、サーバー側の実際の課金トークン数とは一致しない。

import type { RecognizedMedia } from './recognition.js';

/**
 * Raw-resource token estimate for an omni media input.
 *
 * The formula set is versioned via `method` so a revised estimator (e.g.
 * one aligned with confirmed server-side accounting) can be added and
 * switched without touching call sites. Consumers must treat
 * `status: 'unavailable'` as "no estimate" — never guess missing fields.
 *
 * 日本語
 * omni メディア入力の生リソース（raw resource）トークン見積もり。
 *
 * 計算式のセットは `method` でバージョン管理されているので、改訂版の見積もり器
 * （例: サーバー側の実際の集計と一致が確認されたもの）を追加・切り替えても呼び出し側を
 * 変更せずに済む。利用側は `status: 'unavailable'` を「見積もりなし」として扱うこと。
 * 欠けているフィールドを推測で補ってはならない。
 */
export interface OmniTokenEstimate {
  /** Estimated token count for the raw resource. （生リソースの推定トークン数） */
  estimatedTokenCount: number;
  /** Estimator identity+version that produced this value. （この値を算出した見積もり器の識別子＋バージョン） */
  // 【補足】`'raw-resource-v1'` は文字列リテラル型。この値しか代入できない（Java の enum の 1 要素に近い）。
  method: 'raw-resource-v1';
  status: 'ok' | 'unavailable';
}

// 【補足】音声は 1 秒あたり 7 トークンとして見積もる（設計書 §6.4 の式）。
const AUDIO_TOKENS_PER_SECOND = 7;
/** Pixels per visual token: 32×32 patch, 2 pixels per patch cell. （視覚トークン 1 つあたりのピクセル数: 32×32 パッチ、パッチセルあたり 2 ピクセル） */
const VISUAL_PIXELS_PER_TOKEN = 32 * 32 * 2;

/** Positive, finite number — rejects 0, negatives, NaN and Infinity. （正の有限数か判定する。0・負数・NaN・Infinity は不可） */
// 【補足】戻り値型 `value is number` は型ガード（type guard）。true を返した後の分岐では
// 呼び出し側で `value` が `number`（undefined ではない）として扱われる。Java にはない TS 固有の仕組み。
function usable(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

/**
 * Estimate tokens from recognized raw-resource metadata (design doc §6.4):
 *
 *   audioTokens  = ceil(durationSeconds × 7)
 *   visualTokens = ceil(width × height × frameCount / (32 × 32 × 2))
 *
 * - static image → frameCount 1; animated image (GIF/APNG/animated WebP)
 *   → real frameCount from the probe when reported
 * - video → frameCount from ceil(duration × frameRate); audio track of a
 *   video is NOT separately estimated in v1 (the visual term dominates and
 *   the raw formula is already a conservative upper bound)
 * - any required field missing OR degenerate (zero/negative/non-finite) →
 *   status 'unavailable'. `'ok'` means a real estimate: a truncated capture
 *   probing as duration 0 must not produce a 0-token 'ok' that sails under
 *   the transport guard.
 *
 * 日本語
 * 認識済みの生リソースメタデータからトークン数を見積もる（設計書 §6.4）:
 *
 *   audioTokens  = ceil(durationSeconds × 7)
 *   visualTokens = ceil(width × height × frameCount / (32 × 32 × 2))
 *
 * - 静止画 → frameCount は 1。アニメーション画像（GIF/APNG/アニメーション WebP）は
 *   プローブ結果に実フレーム数があればそれを使う。
 * - 動画 → frameCount は ceil(duration × frameRate)。v1 では動画の音声トラックを別途
 *   見積もらない（視覚の項が支配的であり、生リソースの式はすでに保守的な上限値のため）。
 * - 必須フィールドが欠けている、または退化した値（0・負数・非有限）の場合 →
 *   status 'unavailable'。`'ok'` は実際の見積もりを意味する。途中で切れた録画が duration 0
 *   としてプローブされた場合に、0 トークンの 'ok' を返して転送ガードをすり抜けてはならない。
 */
export function estimateRawResourceTokens(
  media: RecognizedMedia,
): OmniTokenEstimate {
  // 【補足】見積もり不能時に返す共通の値。各分岐で早期 return に使う。
  const unavailable: OmniTokenEstimate = {
    estimatedTokenCount: 0,
    method: 'raw-resource-v1',
    status: 'unavailable',
  };

  // 【補足】modality（'audio' | 'image' | 'video' …）で分岐。各 case 内で media.metadata の
  // 必要フィールドを取り出す（image/video では分割代入（destructuring）を使用）。
  // それ以外のモダリティは default で 'unavailable' になる。
  switch (media.modality) {
    case 'audio': {
      const durationMs = media.metadata.durationMs;
      if (!usable(durationMs)) return unavailable;
      return {
        estimatedTokenCount: Math.ceil(
          (durationMs / 1000) * AUDIO_TOKENS_PER_SECOND,
        ),
        method: 'raw-resource-v1',
        status: 'ok',
      };
    }
    case 'image': {
      const { width, height, frameCount } = media.metadata;
      if (!usable(width) || !usable(height)) return unavailable;
      // Animated images (GIF/APNG/animated WebP) carry their real frame
      // count from the probe — a 300-frame GIF estimated as one frame would
      // sail under the transport guard at ~1/300 of its real cost. Static
      // images (and containers whose frame count ffprobe does not report)
      // keep frameCount 1 per the design formula.
      // アニメーション画像（GIF/APNG/アニメーション WebP）はプローブ結果の実フレーム数を持つ。
      // 300 フレームの GIF を 1 フレームとして見積もると、実コストの約 1/300 になり転送ガードを
      // すり抜けてしまう。静止画（および ffprobe がフレーム数を報告しないコンテナ）は、
      // 設計の式どおり frameCount 1 のままにする。
      const frames = usable(frameCount) ? frameCount : 1;
      return {
        estimatedTokenCount: Math.ceil(
          (width * height * frames) / VISUAL_PIXELS_PER_TOKEN,
        ),
        method: 'raw-resource-v1',
        status: 'ok',
      };
    }
    case 'video': {
      const { width, height, durationMs, frameRate } = media.metadata;
      if (
        !usable(width) ||
        !usable(height) ||
        !usable(durationMs) ||
        !usable(frameRate)
      ) {
        return unavailable;
      }
      // 【補足】例: 10 秒・30fps・1920×1080 → 300 フレーム →
      // ceil(1920*1080*300 / 2048) = 303,750 トークン（非常に大きく、転送ガードやポリシー判断の対象になりやすい）。
      const frameCount = Math.ceil((durationMs / 1000) * frameRate);
      return {
        estimatedTokenCount: Math.ceil(
          (width * height * frameCount) / VISUAL_PIXELS_PER_TOKEN,
        ),
        method: 'raw-resource-v1',
        status: 'ok',
      };
    }
    default:
      return unavailable;
  }
}
