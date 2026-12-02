/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../adapters/types.js';

// 【補足】このファイルの役割: チャットのストリーミング中、メッセージ配列の変化が「末尾付近の
// ストリーミング中の 1 行だけ」かどうかを判定する。該当すれば components/MessageList.tsx が
// 重い再計算（ツールグループのマージ等）を省き、キャッシュ済み結果の該当行だけを差し替える。
// 読み取り専用トランスクリプトのビルドでは ./streaming-tail.transcript-stub.ts に差し替えられる。

/** Negative index of the only streaming row that changed, skipping Mod logs. （変化したのがストリーミング中の 1 行だけなら、その行の負のインデックスを返す。末尾の Mod ログ行は読み飛ばす） */
export function streamingTailUpdatePosition(
  previous: readonly Message[] | undefined,
  current: readonly Message[],
): number | undefined {
  // 【補足】判定手順（どれか 1 つでも満たさなければ undefined ＝ 最適化できない）:
  // 1. 前回と今回で配列の長さが同じ（行の追加・削除が無い）
  // 2. 末尾から連続する Mod ログ（system / mod_log）行は参照が変わっていない
  // 3. その手前の対象行より前の行はすべて参照が同一（===）
  // 4. 対象行は同じ ID・同じ role で、assistant か thinking、かつ前後ともストリーミング中
  // 5. assistant の場合は、内容が文字列で、分岐レコード ID・使用量（usage）が同一、
  //    かつ「空白のみ ↔ 中身あり」の切り替わりが無い（表示構造が変わるため）
  // 戻り値は `index - current.length`（例: 最後の行なら -1）。Array.prototype.at() でそのまま使える。
  if (!previous || previous.length !== current.length || current.length === 0) {
    return undefined;
  }
  let index = current.length - 1;
  for (; index > 0; index -= 1) {
    const message = current[index];
    if (message.role !== 'system' || message.source !== 'mod_log') break;
    if (previous[index] !== message) return undefined;
  }
  for (let i = 0; i < index; i += 1) {
    if (previous[i] !== current[i]) return undefined;
  }
  const before = previous[index];
  const after = current[index];
  if (
    before.id !== after.id ||
    before.role !== after.role ||
    (after.role !== 'assistant' && after.role !== 'thinking') ||
    (before.role !== 'assistant' && before.role !== 'thinking') ||
    before.isStreaming !== true ||
    after.isStreaming !== true
  ) {
    return undefined;
  }
  if (
    before.role === 'assistant' &&
    after.role === 'assistant' &&
    (typeof before.content !== 'string' ||
      typeof after.content !== 'string' ||
      before.branchRecordId !== after.branchRecordId ||
      before.usage !== after.usage ||
      Boolean(before.content.trim()) !== Boolean(after.content.trim()))
  ) {
    return undefined;
  }
  return index - current.length;
}
