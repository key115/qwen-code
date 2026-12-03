/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モバイルブラウザでソフトウェアキーボードが開いたとき、
// Web Shell のルート要素の下端がどれだけ隠れているかを計算する。
// App.tsx がこの値を使って入力欄（composer）を持ち上げ、キーボードに隠れないようにする。
// 「Visual Viewport」はブラウザ API（window.visualViewport）で、キーボードやピンチズームで
// 実際に見えている領域を表す（レイアウト用のビューポートとは別物）。

// 【補足】window.visualViewport から必要なプロパティだけを抜き出した型（テストで偽の値を渡しやすくするため）。
interface VisualViewportGeometry {
  height: number;
  offsetTop: number;
  scale: number;
}

/** The part of a shell's bottom edge hidden below the visible viewport. （シェル下端のうち、見えている領域より下に隠れている部分の高さ px） */
// 【補足】計算式: ルート下端 − (表示領域の上端オフセット + 表示領域の高さ)。負なら 0、
// ルート自身の高さを超えないよう clamp する。Pick<DOMRect, ...> は DOMRect から指定プロパティだけを
// 取り出す TypeScript のユーティリティ型。
export function visualViewportBottomInset(
  root: Pick<DOMRect, 'bottom' | 'height'>,
  viewport: VisualViewportGeometry,
): number {
  // Pinch zoom also shrinks the visual viewport. Treating that as keyboard
  // occlusion would make the composer jump while the user zooms a message.
  // ピンチズームでも visual viewport は縮む。これをキーボードによる隠れと誤認すると、
  // ユーザーがメッセージを拡大している最中に入力欄が跳ねてしまう。
  if (viewport.scale !== 1) return 0;
  return Math.min(
    root.height,
    Math.max(0, root.bottom - viewport.offsetTop - viewport.height),
  );
}
