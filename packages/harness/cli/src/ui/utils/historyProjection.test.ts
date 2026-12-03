/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: historyProjection.ts のテスト。会話履歴を描画する前の「表示用の下ごしらえ」を検証する。
// - computeSuppressNarrationFlags: トピック更新ツール（update_topic）を呼んだターンで、その前の語りを隠すフラグを作る。
// - projectHistoryForDisplay: 各履歴に「思考の連続の先頭か」「ツールグループの境界か」「直前の項目の種類」などの
//   メタデータを付ける（hooks/useConversationContent.tsx や components/TranscriptHistoryView.tsx で使用）。
// - buildPendingHistoryItems: 応答中（未確定）の表示項目を組み立てる（ui/session/cliSessionBridge.ts で使用）。
// 長い履歴は anchoredWindow() で一部だけを切り出して描画するため、切り出し境界でメタデータが崩れないことが重要。
import { describe, expect, it } from 'vitest';
import {
  CoreToolCallStatus,
  MessageType,
  type HistoryItem,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
} from '../types.js';
import { anchoredWindow } from './anchoredWindow.js';
import {
  buildPendingHistoryItems,
  computeSuppressNarrationFlags,
  projectHistoryForDisplay,
} from './historyProjection.js';

describe('projectHistoryForDisplay', () => {
  // 【補足】ユーザー入力 → 思考 → update_topic のツールグループ、という 1 ターン。
  // 機能が有効なら、トピックツールの直前の思考だけが隠される（[false, true, false]）。
  // 第 2 引数 enabled が false なら、判定関数が何を返しても全部 false になる。
  it('computes narration flags against the projected item order', () => {
    const history: HistoryItem[] = [
      { id: 1, type: 'user', text: 'prompt' },
      {
        id: 2,
        type: 'thinking',
        thought: { subject: 'Thinking', description: 'narration' },
      },
      {
        id: 3,
        type: 'tool_group',
        tools: [
          {
            callId: 'topic-1',
            name: 'update_topic',
            description: 'topic',
            status: CoreToolCallStatus.Success,
            resultDisplay: undefined,
            confirmationDetails: undefined,
          },
        ],
      },
    ];

    expect(
      computeSuppressNarrationFlags(
        history,
        true,
        (name) => name === 'update_topic',
      ),
    ).toEqual([false, true, false]);
    expect(
      computeSuppressNarrationFlags(history, false, () => true),
    ).toEqual([false, false, false]);
  });

  // 【補足】61 件の履歴を capacity 50 / step 10 のウィンドウで切り出すと、先頭は index 11（id 12 の思考）になり、
  // 直前の id 11（ツールグループ）は画面外に隠れる。
  // ウィンドウで切る「前に」全体へメタデータを付けているので、先頭項目でも「直前はツールグループ」
  // （isToolGroupBoundary: true、prevCategory: 'tool-group'）という情報が残ることを確認する。
  // これが崩れると、スクロール位置によって先頭項目の余白や見出しが変わってしまう。
  it('preserves hidden predecessor context at an anchored window boundary', () => {
    const history: HistoryItem[] = Array.from(
      { length: 61 },
      (_, index): HistoryItem => ({
        id: index + 1,
        type: 'user',
        text: `item-${index + 1}`,
      }),
    );
    history[10] = {
      id: 11,
      type: 'tool_group',
      tools: [],
    };
    history[11] = {
      id: 12,
      type: 'thinking',
      thought: { subject: 'Thinking', description: 'continued' },
    };
    const flags = new Array<boolean>(history.length).fill(false);
    flags[11] = true;

    const projected = projectHistoryForDisplay(history, flags);
    const window = anchoredWindow(projected, null, {
      capacity: 50,
      step: 10,
      keyOf: (entry) => entry.item.id,
    });

    expect(window.startIndex).toBe(11);
    expect(window.items[0]).toMatchObject({
      item: { id: 12 },
      isFirstThinking: true,
      isToolGroupBoundary: true,
      suppressNarration: true,
      prevCategory: 'tool-group',
    });
  });

  // 【補足】思考が 2 件続き、1 件目がウィンドウ外に隠れた場合。先頭に見えている 2 件目は思考の続きなので、
  // isFirstThinking は false（「Thinking」の見出しを再表示しない）。
  it('does not restart a thinking group when its predecessor is hidden', () => {
    const history: HistoryItem[] = Array.from(
      { length: 61 },
      (_, index): HistoryItem => ({
        id: index + 1,
        type: 'user',
        text: `item-${index + 1}`,
      }),
    );
    history[10] = {
      id: 11,
      type: 'thinking',
      thought: { subject: 'Thinking', description: 'part one' },
    };
    history[11] = {
      id: 12,
      type: 'thinking',
      thought: { subject: 'Thinking', description: 'part two' },
    };

    const projected = projectHistoryForDisplay(history, []);
    const window = anchoredWindow(projected, null, {
      capacity: 50,
      step: 10,
      keyOf: (entry) => entry.item.id,
    });

    expect(window.items[0]?.isFirstThinking).toBe(false);
    expect(window.items[0]?.prevCategory).toBe('thinking');
  });

  // 【補足】呼び出し側がすでに切り出した一部の履歴だけを渡す場合は、第 3 引数でウィンドウ外の直前の 1 件を渡す。
  // それに基づいて先頭項目のメタデータが計算されることを確認する。
  it('preserves predecessor metadata when projection starts after a raw window', () => {
    const predecessor: HistoryItem = {
      id: 1,
      type: 'tool_group',
      tools: [],
    };
    const visible: HistoryItem[] = [
      {
        id: 2,
        type: 'thinking',
        thought: { subject: 'Thinking', description: 'continued' },
      },
    ];

    expect(projectHistoryForDisplay(visible, [], predecessor)[0]).toMatchObject(
      {
        isFirstThinking: true,
        isToolGroupBoundary: true,
        prevCategory: 'tool-group',
      },
    );
  });
});

// 【補足】応答中の表示項目は 2 通りの材料から作られる。
// A. エージェント本体側から届いた表示用スナップショット（pendingDisplayHistory）があれば、それを正とする。
// B. なければ、思考の要約（thought）・応答途中のテキスト・承認待ちツールから組み立てる。
// どちらの場合も、承認待ちツールは必ず表示しないとユーザーが承認できず処理が止まってしまう。
describe('buildPendingHistoryItems', () => {
  const thought = { subject: 'Thinking', description: 'Working on it' };
  const emptyState = {
    pendingDisplayHistory: null,
    pendingAssistantText: '',
    pendingApprovalTools: [],
    thought: null,
  };
  // 【補足】承認待ち（AwaitingApproval）のツール表示データを作るヘルパー。
  // callId はツール呼び出しの ID、correlationId は要求を対応付けるための別の ID（省略可）。
  const makeTool = (
    callId: string,
    correlationId?: string,
  ): IndividualToolCallDisplay => ({
    callId,
    correlationId,
    name: 'ask_user',
    description: 'Waiting for an answer',
    status: CoreToolCallStatus.AwaitingApproval,
    resultDisplay: undefined,
    confirmationDetails: undefined,
  });

  // 【補足】B の場合、思考 → 応答テキスト → 承認待ちツールの順に並ぶ。材料が何もなければ空配列。
  it('orders fallback thinking, assistant text and approvals', () => {
    const tool = makeTool('call-1');
    expect(
      buildPendingHistoryItems({
        pendingDisplayHistory: null,
        pendingAssistantText: 'Hello',
        pendingApprovalTools: [tool],
        thought,
      }),
    ).toEqual([
      { type: 'thinking', thought },
      { type: MessageType.GEMINI, text: 'Hello' },
      { type: 'tool_group', tools: [tool] },
    ]);
    expect(buildPendingHistoryItems(emptyState)).toEqual([]);
  });

  // 【補足】スナップショットがあれば、手元の応答テキストや思考は使わない（二重表示の防止）。
  // 待ち行列の表示（MODEL_QUEUE）は別の場所に出すので、ここからは除外される。
  it('prefers display items over fallback text and thinking and filters model queue items', () => {
    const displayed: HistoryItemWithoutId = {
      type: MessageType.GEMINI,
      text: 'Already projected',
    };
    expect(
      buildPendingHistoryItems({
        ...emptyState,
        pendingDisplayHistory: [
          {
            type: MessageType.MODEL_QUEUE,
            modelQueue: { status: 'queued', progress: 55 },
          },
          displayed,
        ],
        pendingAssistantText: 'Fallback text',
        thought,
      }),
    ).toEqual([displayed]);
  });

  // 【補足】空配列のスナップショットも「何も表示しない」という正式な状態として扱い、手元のテキストに戻らない
  // （null は「スナップショットがない」、[] は「表示するものがない」で意味が異なる）。
  // ただし承認待ちツールだけは追加で表示する。
  it('keeps an empty display snapshot authoritative while still showing approvals', () => {
    const state = {
      ...emptyState,
      pendingDisplayHistory: [],
      pendingAssistantText: 'Fallback text',
      thought,
    };
    expect(buildPendingHistoryItems(state)).toEqual([]);
    const tool = makeTool('call-1');
    expect(
      buildPendingHistoryItems({ ...state, pendingApprovalTools: [tool] }),
    ).toEqual([{ type: 'tool_group', tools: [tool] }]);
  });

  // 【補足】スナップショットにすでに含まれるツールと、承認待ちツールが同じものかの判定表。
  // 判定規則: どちらかに correlationId があれば correlationId 同士を比べ、どちらにもなければ callId を比べる。
  // missing が true の行は「別物と判定され、承認待ちツールが追加で表示される」ことを期待する。
  // 空文字の correlationId は「ない」とみなして callId で比べる（最後の行）。
  // テスト名の $name は各行の name プロパティを埋め込む。
  it.each([
    {
      name: 'matches correlation IDs even when call IDs differ',
      displayed: makeTool('display-call', 'request-1'),
      pending: makeTool('pending-call', 'request-1'),
      missing: false,
    },
    {
      name: 'matches call IDs when correlation IDs are absent',
      displayed: makeTool('call-1'),
      pending: makeTool('call-1'),
      missing: false,
    },
    {
      name: 'keeps different correlation IDs even when call IDs match',
      displayed: makeTool('call-1', 'request-1'),
      pending: makeTool('call-1', 'request-2'),
      missing: true,
    },
    {
      name: 'keeps a live approval when its display snapshot lacks the request ID',
      displayed: makeTool('call-1'),
      pending: makeTool('call-1', 'request-1'),
      missing: true,
    },
    {
      name: 'keeps an uncorrelated approval separate from a correlated display',
      displayed: makeTool('call-1', 'request-1'),
      pending: makeTool('call-1'),
      missing: true,
    },
    {
      name: 'keeps correlation IDs separate from matching call IDs',
      displayed: makeTool('display-call', 'shared-id'),
      pending: makeTool('shared-id'),
      missing: true,
    },
    {
      name: 'falls back to call IDs for empty correlation IDs',
      displayed: makeTool('call-1', ''),
      pending: makeTool('call-1'),
      missing: false,
    },
  ])('$name', ({ displayed, pending, missing }) => {
    const displayItem: HistoryItemWithoutId = {
      type: 'tool_group',
      tools: [displayed],
    };
    expect(
      buildPendingHistoryItems({
        ...emptyState,
        pendingDisplayHistory: [displayItem],
        pendingApprovalTools: [pending],
      }),
    ).toEqual(
      missing
        ? [displayItem, { type: 'tool_group', tools: [pending] }]
        : [displayItem],
    );
  });

  // 【補足】スナップショットにないツールだけを、入力の順序のまま末尾の 1 つのツールグループにまとめる。
  // Object.freeze で入力を凍結（変更すると例外になる）し、関数が入力を書き換えていないことを確認する。
  // toBe で既存の表示項目が同じ参照のまま返ることも確認している（React の再描画を減らすため）。
  it('appends only missing approvals in input order without changing the inputs', () => {
    const displayedTool = makeTool('call-1', 'request-1');
    const missingTools = [makeTool('call-2'), makeTool('call-3')];
    const displayItems: HistoryItemWithoutId[] = [
      { type: 'tool_group', tools: [displayedTool] },
      { type: MessageType.GEMINI, text: 'Already projected' },
    ];
    const pendingTools = [missingTools[0], displayedTool, missingTools[1]];
    Object.freeze(displayedTool);
    const toolGroup = displayItems[0];
    if (toolGroup.type === 'tool_group') Object.freeze(toolGroup.tools);
    displayItems.forEach(Object.freeze);
    Object.freeze(displayItems);
    pendingTools.forEach(Object.freeze);
    Object.freeze(pendingTools);

    const result = buildPendingHistoryItems({
      ...emptyState,
      pendingDisplayHistory: displayItems,
      pendingApprovalTools: pendingTools,
    });

    expect(result).toEqual([
      ...displayItems,
      { type: 'tool_group', tools: missingTools },
    ]);
    expect(result[0]).toBe(displayItems[0]);
    expect(result[1]).toBe(displayItems[1]);
    expect(pendingTools).toEqual([
      missingTools[0],
      displayedTool,
      missingTools[1],
    ]);
  });
});
