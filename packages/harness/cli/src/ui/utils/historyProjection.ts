/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴を画面に描画する前の「表示用の下ごしらえ」を行う純粋関数群。
// - computeSuppressNarrationFlags / projectHistoryForDisplay: hooks/useConversationContent.tsx と
//   components/TranscriptHistoryView.tsx が、各アイテムの余白や見出しの出し方を決めるのに使う。
// - buildPendingHistoryItems: ui/session/cliSessionBridge.ts が、確定前（応答中）のアイテム一覧を組み立てる。

import { getSpacingCategory } from '../constants/messageLayout.js';
import type { SpacingCategory } from '../constants/messageLayout.js';
import {
  MessageType,
  type HistoryItem,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
  type ThoughtSummary,
} from '../types.js';

// 【補足】履歴 1 件 + 表示用メタデータ。
// isFirstThinking: 連続する思考ブロックの先頭か（見出しを 1 回だけ出すため）。
// isToolGroupBoundary: ツールグループ自身か、その直後か（区切り線や余白の調整用）。
// suppressNarration: 語り（説明テキスト）を非表示にするか。
// category / prevCategory: 自分と直前のアイテムの余白カテゴリ（アイテム間の空行数を決める）。
// `<T = HistoryItem>` はジェネリクスの既定型引数で、Java の総称型に既定値を付けられるようなもの。
export interface ProjectedHistoryItem<T = HistoryItem> {
  item: T;
  isFirstThinking: boolean;
  isToolGroupBoundary: boolean;
  suppressNarration: boolean;
  category: SpacingCategory;
  prevCategory: SpacingCategory | undefined;
}

// 【補足】「トピック更新ツール（update_topic）」を呼んだターンでは、その前に出たモデルの語り
// （thinking / gemini 応答 / カスタム表示）を隠すためのフラグ配列を作る。トピック表示が要約の役割を
// 果たすので、冗長な語りを重ねて表示しないための機能（enabled が false なら全部 false）。
// アルゴリズム: 履歴を末尾から先頭へ逆順に走査する。
// 1. tool_group に当たったら「それがトピックツールを含むか」を toolGroupInTurn に記録する。
// 2. 語り系のアイテムは、その直後（時系列で後ろ）の tool_group がトピックツールなら隠す。
// 3. user / user_shell（ユーザー入力）に当たったらターンの境界なのでリセットする。
export function computeSuppressNarrationFlags(
  history: readonly HistoryItemWithoutId[],
  enabled: boolean,
  isTopicTool: (name: string) => boolean,
): boolean[] {
  const flags = new Array<boolean>(history.length).fill(false);
  if (!enabled) return flags;

  let toolGroupInTurn = false;
  for (let index = history.length - 1; index >= 0; index--) {
    const item = history[index];
    if (item.type === 'user' || item.type === 'user_shell') {
      toolGroupInTurn = false;
    } else if (item.type === 'tool_group') {
      toolGroupInTurn = item.tools.some((tool) => isTopicTool(tool.name));
    } else if (
      (item.type === 'thinking' ||
        item.type === 'gemini' ||
        item.type === 'gemini_content' ||
        item.type === 'custom_content') &&
      toolGroupInTurn
    ) {
      flags[index] = true;
    }
  }

  return flags;
}

/**
 * Computes boundary-sensitive display metadata before a render window is cut.
 * The first visible item therefore retains context from its hidden predecessor.
 */
// 描画範囲を切り出す前に、境界の影響を受ける表示用メタデータを求める。
// そのため、先頭の表示項目にも範囲の直前に隠れている項目の文脈が残る。
export function projectHistoryForDisplay<T extends HistoryItemWithoutId>(
  history: readonly T[],
  suppressNarrationFlags: readonly boolean[],
  previousHistoryItem?: HistoryItemWithoutId,
): Array<ProjectedHistoryItem<T>> {
  // 【補足】描画対象は履歴の一部（ウィンドウ）だけのことがあるため、先頭アイテムの「直前」は
  // 引数 previousHistoryItem（ウィンドウ外の 1 件）で補う。これが無いと、スクロール位置によって
  // 先頭アイテムの余白や見出しが変わってしまう。
  return history.map((item, index) => {
    const previousItem =
      index === 0 ? previousHistoryItem : history[index - 1];
    const previousType = previousItem?.type;

    return {
      item,
      isFirstThinking:
        item.type === 'thinking' && previousType !== 'thinking',
      isToolGroupBoundary:
        item.type === 'tool_group' || previousType === 'tool_group',
      suppressNarration: suppressNarrationFlags[index] ?? false,
      category: getSpacingCategory(item.type),
      prevCategory: previousItem
        ? getSpacingCategory(previousItem.type)
        : undefined,
    };
  });
}

/** Builds pending terminal items while preserving display snapshot precedence. */
// 表示用スナップショットの優先順位を保ちながら、端末に表示する保留中の項目を組み立てる。
export function buildPendingHistoryItems({
  pendingDisplayHistory,
  pendingAssistantText,
  pendingApprovalTools,
  thought,
}: {
  pendingDisplayHistory: HistoryItemWithoutId[] | null;
  pendingAssistantText: string;
  pendingApprovalTools: IndividualToolCallDisplay[];
  thought: ThoughtSummary | null;
}): HistoryItemWithoutId[] {
  // 【補足】組み立ての方針:
  // A. サーバーから表示用スナップショット（pendingDisplayHistory）が届いていればそれを正とする。
  //    キュー待ち表示（MODEL_QUEUE）は別の場所に出すので除外し、承認待ちツールのうち
  //    スナップショットにまだ含まれないものだけを末尾の tool_group として補う。
  //    同一ツールの判定は correlationId（どちらかにあれば）→ 無ければ callId で行う。
  // B. スナップショットが無ければ、思考サマリー・応答テキスト・承認待ちツールから自前で組み立てる。
  // 承認待ちツールを必ず表示に含めないと、ユーザーが承認ダイアログを見られず処理が止まってしまう。
  const approvalItem =
    pendingApprovalTools.length > 0
      ? ({
          type: 'tool_group',
          tools: pendingApprovalTools,
        } as HistoryItemWithoutId)
      : null;

  if (pendingDisplayHistory !== null) {
    const visiblePendingDisplayHistory = pendingDisplayHistory.filter(
      (item) => item.type !== MessageType.MODEL_QUEUE,
    );
    if (!approvalItem) {
      return visiblePendingDisplayHistory;
    }
    const displayTools = visiblePendingDisplayHistory
      .filter(
        (item): item is Extract<HistoryItemWithoutId, { type: 'tool_group' }> =>
          item.type === 'tool_group',
      )
      .flatMap((item) => item.tools);
    const missingTools = pendingApprovalTools.filter(
      (tool) =>
        !displayTools.some((display) =>
          tool.correlationId || display.correlationId
            ? tool.correlationId === display.correlationId
            : tool.callId === display.callId,
        ),
    );
    if (missingTools.length === 0) {
      return visiblePendingDisplayHistory;
    }
    return [
      ...visiblePendingDisplayHistory,
      {
        type: 'tool_group',
        tools: missingTools,
      },
    ];
  }

  const items: HistoryItemWithoutId[] = [];
  if (thought) {
    items.push({
      type: 'thinking',
      thought,
    });
  }
  if (pendingAssistantText) {
    items.push({
      type: MessageType.GEMINI,
      text: pendingAssistantText,
    });
  }
  if (approvalItem) {
    items.push(approvalItem);
  }
  return items;
}
