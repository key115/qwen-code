/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 応答中（確定前）の履歴アイテムに、描画のたびに変わらない
// 「安定したキー（React の key）と ID」を割り当てる。hooks/useConversationContent.tsx から呼ばれる。
// 確定前の履歴は、ストリーミングでテキストが伸びたり、前のアイテムが確定して抜けたり、
// 新しいアイテムが挿入されたりして、配列内の位置が頻繁に変わる。配列の添字を key にすると
// React が別のコンポーネントとみなして作り直し、ちらつきや状態（展開/折りたたみ等）の消失が起きる。
// そこで「前回のどのアイテムと同じものか」を内容から推定して、前回の key/id を引き継ぐ。

import type { HistoryItemWithoutId } from '../types.js';

export interface StablePendingHistoryItem {
  item: HistoryItemWithoutId;
  key: string;
  id: number;
}

// 【補足】scope は会話の識別番号（useConversationContent.tsx が uiState.conversationKey を渡す）。
// 会話が切り替わる（/clear やセッション再開など【推測】）と値が変わる。
// scope が変わったら前回の対応付けは捨てて ID を 1 から振り直す。
// nextId は次に払い出す連番。確定済み履歴の ID と衝突しないよう、実際の id には負数（-id）を使う。
export interface StablePendingHistoryState {
  scope: number;
  nextId: number;
  items: readonly StablePendingHistoryItem[];
}

export function createStablePendingHistoryState(
  scope: number,
): StablePendingHistoryState {
  return { scope, nextId: 1, items: [] };
}

type MatchCandidate = {
  currentIndex: number;
  previousIndex: number;
  score: number;
};

/**
 * Reconciles live history by semantic identity instead of array position. Items
 * that move because a sibling was inserted or committed retain their key and
 * synthetic numeric id.
 */
// 実行中の履歴は、配列の位置ではなく項目の意味上の同一性に基づいて照合する。
// 兄弟項目の挿入や確定で移動した項目でも、キーと合成した数値 ID を維持する。
export function reconcileStablePendingHistory(
  previousState: StablePendingHistoryState,
  currentItems: readonly HistoryItemWithoutId[],
  scope: number,
): StablePendingHistoryState {
  const previousItems =
    previousState.scope === scope ? previousState.items : [];
  let nextId = previousState.scope === scope ? previousState.nextId : 1;
  // 【補足】アルゴリズム（貪欲法によるマッチング）:
  // 1. 「今回の各アイテム × 前回の各アイテム」の全組み合わせについて類似度スコアを計算し、0 より大きいものを候補にする。
  // 2. 候補をスコアの高い順 → 位置のずれが小さい順 → 添字の小さい順に並べる。
  // 3. 上から順に、まだ使われていない今回・前回のペアを確定させる（1 対 1 対応）。
  // 4. 対応が付いた今回アイテムは前回の key/id を引き継ぎ、付かなかったものには新しい key/id を払い出す。
  const candidates: MatchCandidate[] = [];

  for (let currentIndex = 0; currentIndex < currentItems.length; currentIndex++) {
    for (
      let previousIndex = 0;
      previousIndex < previousItems.length;
      previousIndex++
    ) {
      const score = pendingItemMatchScore(
        previousItems[previousIndex].item,
        currentItems[currentIndex],
      );
      if (score > 0) {
        candidates.push({ currentIndex, previousIndex, score });
      }
    }
  }

  candidates.sort(
    (left, right) =>
      right.score - left.score ||
      Math.abs(left.currentIndex - left.previousIndex) -
        Math.abs(right.currentIndex - right.previousIndex) ||
      left.currentIndex - right.currentIndex ||
      left.previousIndex - right.previousIndex,
  );

  const matchedCurrent = new Map<number, StablePendingHistoryItem>();
  const usedPrevious = new Set<number>();
  for (const candidate of candidates) {
    if (
      matchedCurrent.has(candidate.currentIndex) ||
      usedPrevious.has(candidate.previousIndex)
    ) {
      continue;
    }
    matchedCurrent.set(
      candidate.currentIndex,
      previousItems[candidate.previousIndex],
    );
    usedPrevious.add(candidate.previousIndex);
  }

  const items = currentItems.map((item, index): StablePendingHistoryItem => {
    const previous = matchedCurrent.get(index);
    if (previous) {
      return { ...previous, item };
    }

    const id = nextId++;
    return {
      item,
      id: -id,
      key: `pending:${scope}:${id}`,
    };
  });

  return { scope, nextId, items };
}

// 【補足】2 つのアイテムが「同じもの」である確からしさのスコア（0 = 別物）。目安:
// 1000 同一オブジェクト / 950 ツール呼び出し ID・リクエスト ID などの識別子が一致 /
// 900 ツール群の一部が重なる / 850 テキスト完全一致 / 800 テキストが前回の続き（前方一致で伸びた）/
// 700〜600 種類や属性だけ一致する弱い手がかり。種類（type）が違えば必ず 0。
function pendingItemMatchScore(
  previous: HistoryItemWithoutId,
  current: HistoryItemWithoutId,
): number {
  if (previous === current) return 1000;
  if (previous.type !== current.type) return 0;

  if (
    previous.toolCallId &&
    current.toolCallId &&
    previous.toolCallId === current.toolCallId
  ) {
    return 950;
  }

  if (previous.type === 'tool_group' && current.type === 'tool_group') {
    const previousIds = new Set(previous.tools.map((tool) => tool.callId));
    const currentIds = current.tools.map((tool) => tool.callId);
    if (
      previousIds.size > 0 &&
      currentIds.length > 0 &&
      currentIds.every((id) => previousIds.has(id)) &&
      previousIds.size === currentIds.length
    ) {
      return 950;
    }
    if (currentIds.some((id) => previousIds.has(id))) return 900;
    if (
      previous.tools.length === 0 &&
      current.tools.length === 0 &&
      previous.borderTop === current.borderTop &&
      previous.borderBottom === current.borderBottom
    ) {
      return 700;
    }
    return 0;
  }

  if (previous.type === 'model_queue' && current.type === 'model_queue') {
    const previousKey =
      previous.modelQueue.requestId ?? previous.modelQueue.requestSetId;
    const currentKey = current.modelQueue.requestId ?? current.modelQueue.requestSetId;
    if (previousKey && currentKey) return previousKey === currentKey ? 950 : 0;
    return previous.modelQueue.modelKey === current.modelQueue.modelKey &&
      previous.modelQueue.queueType === current.modelQueue.queueType
      ? 700
      : 0;
  }

  if (previous.type === 'subagent' && current.type === 'subagent') {
    if (previous.parentToolUseId || current.parentToolUseId) {
      return previous.parentToolUseId === current.parentToolUseId &&
        previous.agentName === current.agentName
        ? 950
        : 0;
    }
    return previous.agentName === current.agentName ? 650 : 0;
  }

  if (previous.type === 'thinking' && current.type === 'thinking') {
    const progressiveScore = progressiveTextScore(
      `${previous.thought.subject}\n${previous.thought.description}`,
      `${current.thought.subject}\n${current.thought.description}`,
    );
    // parseThought can move text from description to subject as soon as a
    // closing delimiter arrives, even though it is still the same live block.
    // 終了区切りが到着すると、parseThought は同じ処理中のブロックであっても、テキストを description から subject に移すことがある。
    return progressiveScore || 600;
  }

  if (previous.type === 'help' && current.type === 'help') {
    return previous.timestamp.getTime() === current.timestamp.getTime() ? 900 : 0;
  }

  const previousText = previous.text;
  const currentText = current.text;
  if (typeof previousText === 'string' && typeof currentText === 'string') {
    return progressiveTextScore(previousText, currentText);
  }

  return 0;
}

// 【補足】ストリーミング中のテキストは前回の内容に追記される形で伸びるので、
// 「今回が前回で始まり、かつ長い」なら同じアイテムが成長したとみなす。
function progressiveTextScore(previous: string, current: string): number {
  if (previous === current) return 850;
  if (current.length > previous.length && current.startsWith(previous)) {
    return 800;
  }
  return 0;
}
