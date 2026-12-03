/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TimelineModel } from './buildTimeline';

// 【補足】このファイルの役割: タイムライン（概要ストリップ）上でドラッグして選んだ時間範囲に
// 含まれる行を求める。結果は buildTrajectoryLayout.ts の trajectoryRowsInRange() に渡され、表を絞り込む。
// - components/artifacts/TrajectoryPanel.tsx / TrajectoryOverview.tsx / TrajectoryWaterfallCell.tsx から使われる。

/**
 * A stretch of the overview's domain, in the same compressed milliseconds as
 * the spans. Always ordered: `start <= end`.
 *
 * 日本語
 * 概要表示の時間軸上の一区間。バーと同じ圧縮後のミリ秒で表す。常に `start <= end` の順。
 */
export interface TimelineRange {
  start: number;
  end: number;
}

/**
 * Rows whose span was running at any point in the range, ends included.
 *
 * With idle time cut out of the domain, spans cover it end to end, so any
 * range finds at least one row. In `clock` mode the gaps stay on the axis, and
 * a range that falls inside one finds nothing — an ordinary answer the panel
 * says in words rather than an edge case.
 *
 * Closed on both sides so a zero-length span sitting on an edge — a tool that
 * reported 0 ms, or a range made by a drag that stopped exactly on a bar's
 * end — still counts as inside rather than vanishing from both sides.
 *
 * 日本語
 * 範囲内のどこかで実行中だったバーを持つ行（端点を含む）。
 *
 * 時間軸から空き時間を切り取った（active）モードでは、バーが軸を端から端まで覆うので、
 * どんな範囲でも少なくとも 1 行は見つかる。`clock` モードでは空きが軸に残るので、空きの中に
 * 収まる範囲では何も見つからない。それはパネルが言葉で伝える普通の結果であり、特殊ケースではない。
 *
 * 両端を閉区間にしているのは、端にちょうど乗った長さ 0 のバー（0 ms と報告したツールや、
 * ドラッグがバーの終端ぴったりで止まって作られた範囲）が両側から消えてしまわず、範囲内と数えられるようにするため。
 */
export function rowKeysInRange(
  model: TimelineModel,
  range: TimelineRange,
): Set<string> {
  const keys = new Set<string>();
  for (const span of model.spans) {
    if (span.start <= range.end && span.end >= range.start) {
      keys.add(span.rowKey);
    }
  }
  return keys;
}
