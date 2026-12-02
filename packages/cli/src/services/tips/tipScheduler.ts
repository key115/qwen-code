/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tip selection algorithm — picks the most relevant tip to show.
 *
 * 日本語
 * ヒント選択アルゴリズム — 表示すべき最も適切なヒントを選ぶ。
 */

// 【補足】このファイルの役割: tipRegistry の候補と TipHistory の履歴から、表示するヒントを 1 件決める
// 純粋に近い関数 selectTip() を提供する（副作用は持たず、recordShown() は呼び出し側が行う）。
// 呼び出し元: packages/cli/src/ui/components/Tips.tsx（'startup'）、
// packages/cli/src/ui/hooks/useContextualTips.ts（'post-response'）。

import type { TipHistory } from './tipHistory.js';
import type { ContextualTip, TipContext, TipTrigger } from './tipRegistry.js';

/**
 * Select the best tip to show for a given trigger event.
 *
 * Algorithm:
 * 1. Filter by trigger type
 * 2. Filter by isRelevant(context)
 * 3. Filter by cooldown
 * 4. Sort by priority desc, then LRU (least recently shown first)
 * 5. Return first match
 *
 * 日本語
 * 指定されたトリガーイベントに対して表示すべき最適なヒントを選ぶ。
 *
 * アルゴリズム:
 * 1. トリガー種別で絞り込む
 * 2. isRelevant(context) で絞り込む
 * 3. クールダウンで絞り込む
 * 4. priority の降順、次に LRU（最も長く表示されていないものを先）で並べ替える
 * 5. 先頭の 1 件を返す
 *
 * 【補足】候補がなければ null を返す。isRelevant が例外を投げたヒントは除外して処理を継続する
 * （1 件の不具合でヒント機能全体が止まらないようにするため）。
 */
export function selectTip(
  trigger: TipTrigger,
  context: TipContext,
  tips: ContextualTip[],
  history: TipHistory,
): ContextualTip | null {
  const candidates = tips
    .filter((tip) => tip.trigger === trigger)
    .filter((tip) => {
      try {
        return tip.isRelevant(context);
      } catch {
        return false;
      }
    })
    .filter((tip) =>
      history.isCooledDown(
        tip.id,
        tip.cooldownPrompts,
        context.sessionPromptCount,
      ),
    );

  if (candidates.length === 0) return null;

  // Sort by priority desc, then by last-shown asc (LRU)
  // priority の降順、次に最終表示の昇順（LRU）でソートする
  // 【補足】比較関数は Java の Comparator と同じく負/0/正を返す。getLastShown() は
  // セッション内表示済みなら巨大値、過去セッションのみなら最終表示時刻、未表示なら 0 を返す。
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return history.getLastShown(a.id) - history.getLastShown(b.id);
  });

  return candidates[0] ?? null;
}
