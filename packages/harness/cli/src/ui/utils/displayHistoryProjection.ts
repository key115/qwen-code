/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション（エージェント本体側）から届く「表示用の履歴の変化」を、
// UI の履歴状態に反映する。主な呼び出し元: ui/session/cliSessionBridge.ts。
// 変化（DisplayHistoryChange）は 3 種類:
//   - snapshot: 履歴全体のスナップショット（接続直後・再開時など）。まだ履歴が無いときだけ全件を追加する。
//   - append: 確定した項目を 1 件追加する。
//   - pending: まだ確定していない（ストリーミング中の）項目群。保留表示として置き換える。
import { checkExhaustive } from '@qwen-code/core';
import type { HistoryItemWithoutId } from '../types.js';

// 【補足】type プロパティの値で種類を見分ける判別可能なユニオン型（discriminated union）。
// switch (change.type) の各 case の中では、change がその種類の型として扱われる。
export type DisplayHistoryChange =
  | { type: 'snapshot'; items: HistoryItemWithoutId[] }
  | { type: 'append'; item: HistoryItemWithoutId }
  | { type: 'pending'; items: HistoryItemWithoutId[] };

// 【補足】反映先の操作をまとめたインターフェース。UI の状態管理を直接触らず関数で受け取ることで、
// この変換処理を React から切り離してテストしやすくしている。
export interface DisplayHistoryTarget {
  isHistoryAvailable: () => boolean;
  markHistoryAvailable: () => void;
  addHistoryItem: (item: HistoryItemWithoutId) => void;
  setPendingHistory: (items: HistoryItemWithoutId[] | null) => void;
}

// 【補足】メッセージを受け取る前に呼ばれ、「メッセージから作る通常の履歴追加を抑止するか（戻り値 suppress）」を決める。
//   - 表示用履歴が既にある、または表示用イベントを優先する方針なら抑止する（同じ内容の二重表示を防ぐ）。
//   - ただし allowDurableDisplayFallback（復元時に表示用履歴が無く、永続化された履歴から再生する場合）なら抑止せず、
//     保留表示もクリアする。
// 方針の決定は ui/session/messageHistoryPolicy.ts が行う。
export function prepareMessageHistory(
  {
    historyAvailable,
    preferDisplayEvents,
    allowDurableDisplayFallback,
  }: {
    historyAvailable: boolean;
    preferDisplayEvents?: boolean;
    allowDurableDisplayFallback?: boolean;
  },
  setPendingHistory: DisplayHistoryTarget['setPendingHistory'],
): boolean {
  const suppress =
    (historyAvailable || preferDisplayEvents === true) &&
    !allowDurableDisplayFallback;
  if (allowDurableDisplayFallback) {
    setPendingHistory(null);
  }
  return suppress;
}

export function applyDisplayHistoryChange(
  change: DisplayHistoryChange,
  target: DisplayHistoryTarget,
): void {
  switch (change.type) {
    case 'snapshot':
      if (!target.isHistoryAvailable()) {
        for (const item of change.items) target.addHistoryItem(item);
      }
      target.markHistoryAvailable();
      break;
    case 'append':
      target.markHistoryAvailable();
      target.addHistoryItem(change.item);
      break;
    case 'pending':
      target.markHistoryAvailable();
      // 【補足】JSON.parse(JSON.stringify(...)) は簡易的なディープコピー（深いコピー）。
      // 受け取ったオブジェクトを送り元と共有したまま後から変更されると表示が意図せず変わるため、複製して渡す。
      target.setPendingHistory(
        change.items.map(
          (item) => JSON.parse(JSON.stringify(item)) as HistoryItemWithoutId,
        ),
      );
      break;
    // 【補足】checkExhaustive は全種類を case で処理済みかを型チェックで保証する仕組み。
    // 新しい種類を追加して case を書き忘れると、ここでコンパイルエラーになる（Java の sealed + switch の網羅性チェックに近い）。
    default:
      checkExhaustive(change);
  }
}
