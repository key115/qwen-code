/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: stablePendingHistory.ts の reconcileStablePendingHistory() の単体テスト。
// 応答中（確定前）の履歴アイテムは、ストリーミングでテキストが伸びたり、前のアイテムが確定して抜けたり、
// 新しいアイテムが挿入されたりして配列内の位置が変わる。それでも同じアイテムには前回と同じ
// key（React の key）と id を与え続けられるか（＝再描画時のちらつきや状態消失を防げるか）を検証する。
// 呼び出し元は hooks/useConversationContent.tsx。
// 【補足】key の形式は 'pending:<scope>:<連番>'、id は確定済み履歴と衝突しないよう負の連番。

import { CoreToolCallStatus } from '@qwen-code/core';
import { describe, expect, it } from 'vitest';
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import {
  createStablePendingHistoryState,
  reconcileStablePendingHistory,
} from './stablePendingHistory.js';

// 【補足】実行中の Read ツール 1 件を含むツールグループのテストデータを作るヘルパー。
// callId が同じなら「同じツール呼び出し」として対応付けられることを各テストで利用する。
// as IndividualToolCallDisplay は、テストに不要なフィールドを省略するための型アサーション（Java のキャストに近い）。
const toolGroup = (
  callId: string,
  description = 'running',
): HistoryItemWithoutId => ({
  type: 'tool_group',
  tools: [
    {
      callId,
      name: 'Read',
      description,
      status: CoreToolCallStatus.Executing,
      resultDisplay: undefined,
      confirmationDetails: undefined,
    } as IndividualToolCallDisplay,
  ],
});

describe('reconcileStablePendingHistory', () => {
  // 【補足】先頭に info アイテムが挿入され既存 2 件が 1 つずつ後ろにずれても、
  // テキストが 'hel' → 'hello' と伸びても、既存アイテムの key/id が引き継がれること。
  // 挿入された新アイテム（items[0]）には新しい key が振られること。
  it('retains identities when a new item is inserted before the live tail', () => {
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(3),
      [{ type: 'gemini', text: 'hel' }, toolGroup('call-1')],
      3,
    );

    const next = reconcileStablePendingHistory(
      initial,
      [
        { type: 'info', text: 'new' },
        { type: 'gemini', text: 'hello' },
        toolGroup('call-1', 'still running'),
      ],
      3,
    );

    expect(next.items[1]?.key).toBe(initial.items[0]?.key);
    expect(next.items[1]?.id).toBe(initial.items[0]?.id);
    expect(next.items[2]?.key).toBe(initial.items[1]?.key);
    expect(next.items[2]?.id).toBe(initial.items[1]?.id);
    expect(next.items[0]?.key).not.toBe(initial.items[0]?.key);
  });

  // 【補足】先頭の応答テキストが確定して確定前の一覧から抜け、ツールグループが前に詰まっても、
  // ツールグループの key/id が変わらないこと。
  it('keeps surviving siblings stable when another pending item commits', () => {
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(0),
      [{ type: 'gemini', text: 'complete response' }, toolGroup('call-1')],
      0,
    );

    const afterCommit = reconcileStablePendingHistory(
      initial,
      [toolGroup('call-1', 'updated')],
      0,
    );

    expect(afterCommit.items[0]?.key).toBe(initial.items[1]?.key);
    expect(afterCommit.items[0]?.id).toBe(initial.items[1]?.id);
  });

  // 【補足】一度空になってから現れたアイテムは別物として扱い、新しい key/id を振ること。
  // 古い key を使い回すと、React が無関係のコンポーネントの状態を流用してしまう。
  it('allocates a new identity after an item disappears', () => {
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(0),
      [{ type: 'gemini', text: 'first' }],
      0,
    );
    const empty = reconcileStablePendingHistory(initial, [], 0);
    const next = reconcileStablePendingHistory(
      empty,
      [{ type: 'gemini', text: 'second' }],
      0,
    );

    expect(next.items[0]?.key).not.toBe(initial.items[0]?.key);
    expect(next.items[0]?.id).not.toBe(initial.items[0]?.id);
  });

  // 【補足】scope（会話の識別番号）が 1 → 2 に変わったら、内容が似ていても対応付けを捨て、
  // 連番を 1 から振り直す（key が 'pending:2:1' になる）こと。
  it('resets identities when the conversation scope changes', () => {
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(1),
      [{ type: 'gemini', text: 'stream' }],
      1,
    );
    const next = reconcileStablePendingHistory(
      initial,
      [{ type: 'gemini', text: 'streaming' }],
      2,
    );

    expect(next.items[0]?.key).toBe('pending:2:1');
    expect(next.items[0]?.key).not.toBe(initial.items[0]?.key);
  });

  // 【補足】ツールが空のツールグループ（罫線だけを描く「レール」）は callId で照合できないが、
  // 前に info が挿入されて位置がずれても同じ key を保てること（配列添字に頼らない照合）。
  it('keeps an empty tool rail stable without relying on its array index', () => {
    const rail: HistoryItemWithoutId = {
      type: 'tool_group',
      tools: [],
      borderTop: false,
      borderBottom: true,
    };
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(0),
      [rail],
      0,
    );
    const next = reconcileStablePendingHistory(
      initial,
      [{ type: 'info', text: 'inserted' }, { ...rail }],
      0,
    );

    expect(next.items[1]?.key).toBe(initial.items[0]?.key);
  });

  // 【補足】思考（thinking）アイテムは、ストリーミング途中で '**Inspect' のような本文が
  // 解析されて subject（見出し）に移ることがある。内容が大きく変わっても同じアイテムとみなすこと。
  it('keeps a thinking identity when parsing moves text into the subject', () => {
    const initial = reconcileStablePendingHistory(
      createStablePendingHistoryState(0),
      [
        {
          type: 'thinking',
          thought: { subject: '', description: '**Inspect' },
        },
      ],
      0,
    );
    const next = reconcileStablePendingHistory(
      initial,
      [
        {
          type: 'thinking',
          thought: { subject: 'Inspect', description: 'the renderer' },
        },
      ],
      0,
    );

    expect(next.items[0]?.key).toBe(initial.items[0]?.key);
    expect(next.items[0]?.id).toBe(initial.items[0]?.id);
  });
});
