/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { clamp } from '../../ink/layout/geometry.js';

// 【補足】このファイルの役割: モデル API の順番待ち（キュー）表示用の文言・幅を計算する。
// ModelQueueProgressIndicator.tsx と messages/ModelQueueMessage.tsx から使われる。

// 【補足】推定待ち時間（ミリ秒）を「estimated wait 3min」のような粗い表現に変換する。
// 未定義・非有限値・負数は「表示しない」意味で undefined を返す。
// 1 分未満 / 1 分 / 2〜9 分（四捨五入）/ 10 分以上、の 4 段階に丸めることで、
// 推定値の細かな揺れで表示がちらつかないようにしている。
export function formatEstimatedQueueWait(
  waitTimeMs: number | undefined,
): string | undefined {
  if (
    waitTimeMs === undefined ||
    !Number.isFinite(waitTimeMs) ||
    waitTimeMs < 0
  ) {
    return undefined;
  }
  if (waitTimeMs < 60_000) return 'estimated wait less than 1min';
  if (waitTimeMs < 120_000) return 'estimated wait 1min';
  if (waitTimeMs < 600_000) {
    return `estimated wait ${Math.round(waitTimeMs / 60_000)}min`;
  }
  return 'estimated wait over 10min';
}

// 【補足】キュー進捗バーの幅。端末幅から他の表示に必要な幅（reservedWidth）を引き、
// 最小 10・最大 48 文字の範囲に収める（clamp）。狭い端末でも潰れず、広い端末でも伸びすぎない。
export function getModelQueueBarWidth(
  terminalWidth: number,
  reservedWidth: number,
): number {
  return clamp(terminalWidth - reservedWidth, 10, 48);
}
