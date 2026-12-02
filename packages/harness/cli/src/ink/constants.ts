/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// Shared frame interval for render throttling and animations (~30fps).
// Terminal emulators typically render at 30fps or batch output, so 60fps
// yields no visual benefit while doubling CPU/layout work.
// 描画の頻度制限とアニメーションで共有するフレーム間隔（約 30 fps）。
// 端末は通常 30 fps で描画するか出力をまとめるので、60 fps にしても見た目は改善せず CPU とレイアウトの処理が倍になる。
export const FRAME_INTERVAL_MS = 32;
