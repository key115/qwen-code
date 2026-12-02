/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { stringWidth } from './stringWidth.js';

// During streaming, text grows but completed lines are immutable.
// Caching stringWidth per-line avoids re-measuring hundreds of
// unchanged lines on every token (~50x reduction in stringWidth calls).
// ストリーミングでテキストは伸びても確定済みの行は変化しない。
// stringWidth の結果を行ごとに記憶すると、各トークンで何百行も再計測せずに済み、呼び出し回数が約 50 分の 1 になる。
const cache = new Map<string, number>();

const MAX_CACHE_SIZE = 4096;

export function lineWidth(line: string): number {
  const cached = cache.get(line);
  if (cached !== undefined) return cached;

  const width = stringWidth(line);

  // Evict when cache grows too large (e.g. after many different responses).
  // Simple full-clear is fine — the cache repopulates in one frame.
  // 多数の異なる応答などでキャッシュが大きくなりすぎたら消去する。
  // 1 フレームで再び埋まるため、単純な全消去でよい。
  if (cache.size >= MAX_CACHE_SIZE) {
    cache.clear();
  }

  cache.set(line, width);
  return width;
}
