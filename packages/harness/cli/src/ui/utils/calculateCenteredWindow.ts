/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Calculates a scroll window start position that keeps the cursor centered.
 *
 * Three zones:
 * - Top zone (cursor < half): window starts at 0
 * - Middle zone: window centers on cursor (start = cursor - half)
 * - Bottom zone (cursor >= itemCount - half): window sticks to bottom
 *
 * @param cursor - The current active/selected index
 * @param itemCount - Total number of items in the list
 * @param windowSize - Number of items visible in the window
 * @returns The starting index of the visible window
 */
// カーソルを中央に置くスクロール範囲の先頭位置を求める。
// 表示件数の半分を half とし、cursor が half 未満なら先頭は 0、中央付近なら cursor - half、cursor が itemCount - half 以上なら末尾に固定する。
// cursor は選択中のインデックス、itemCount は項目の総数、windowSize は表示できる件数。
// 戻り値は表示範囲の先頭インデックス。
// 【補足】選択リスト（BaseSelectionList.tsx など）で、カーソル移動に合わせて表示範囲をスクロールさせるために使う。
// 例: itemCount=20, windowSize=5（half=2）のとき、cursor=0〜1 → 0、cursor=7 → 5、cursor=18〜19 → 15。
export function calculateCenteredWindow(
  cursor: number,
  itemCount: number,
  windowSize: number,
): number {
  if (itemCount <= windowSize) return 0;
  // 【補足】全項目が窓に収まるならスクロール不要なので常に先頭から表示する。

  const half = Math.floor(windowSize / 2);
  let start = 0;

  if (cursor >= half && cursor < itemCount - half) {
    start = cursor - half;
  } else if (cursor >= itemCount - half) {
    start = itemCount - windowSize;
  }

  return Math.max(0, start);
}
