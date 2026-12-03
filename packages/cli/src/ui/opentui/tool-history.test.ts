/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-session-model.ts の foldLiveEvent()（ストリームイベントをライブ履歴配列へ
// 畳み込む reducer）が 'tool-history' イベントを受けたときの挙動と、snapshotCanonicalHistory()
// （チェックポイント保存用に「正規（canonical）履歴アイテム」を重複なく取り出す処理）の単体テスト。
// 正規履歴アイテムとは、ツールスケジューラー（core 側）が作る ink 互換の tool_group 履歴で、
// 表示用に整形されたカードではなく、元のツール引数（args）などを保持している。巻き戻し時はこちらを使う。
import { describe, expect, it } from 'vitest';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
  type LiveHistoryItem,
} from './live-session-model.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';

describe('scheduler canonical tool group carrier', () => {
  // 【補足】1 つの tool_group（read と edit の 2 ツール）に対して、両方のライブ行が同じ正規アイテムを
  // 参照すること（表示カードから引数を逆算しない）を確認する。手順:
  //   1. tool-start を 2 回流し、ライブ行を 2 つ作る
  //   2. pending: true の tool-history を流す → 両方の行が source を参照し、canonicalPending=true になる。
  //      確定前の行を除けば、スナップショットは空（未確定のものは保存しない）
  //   3. 完了状態の committed（スプレッド構文 `...` でコピーして一部を上書き）を pending: false で流す
  //      → 両方の行が committed に置き換わり、スナップショットには 1 件だけ（重複除去）、しかも同一参照で入る
  it('replaces source on every sibling without deriving raw arguments from formatted cards', () => {
    let items: readonly LiveHistoryItem[] = [];
    for (const id of ['read', 'edit'])
      items = foldLiveEvent(items, {
        type: 'tool-start',
        id,
        tool: id,
        title: id,
      });
    // 【補足】Extract<Union, 条件> はユニオン型から条件に合う型だけを取り出す型ユーティリティ。
    // ここでは HistoryItem のうち type が 'tool_group' のものを指す。
    const source: Extract<HistoryItem, { type: 'tool_group' }> = {
      id: -1,
      type: 'tool_group',
      batchId: 'batch-1',
      memoryReadCount: 1,
      tools: ['read', 'edit'].map((callId) => ({
        callId,
        name: callId,
        description: `actual ${callId}`,
        args: { file_path: '/owned/a', exact: { nested: ['before', 'after'] } },
        status: ToolCallStatus.Confirming,
        resultDisplay: {
          fileDiff: '-before\n+after',
          fileName: 'a',
          originalContent: 'before',
          newContent: 'after',
        },
        confirmationDetails: undefined,
        images: [{ mimeType: 'image/png', data: 'YQ==' }],
        omittedImageCount: 2,
      })),
    };
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: source,
      pending: true,
    });
    expect(items).toHaveLength(2);
    expect(
      items.every(
        (item) => item.canonicalHistoryItem === source && item.canonicalPending,
      ),
    ).toBe(true);
    expect(
      snapshotCanonicalHistory(items.filter((item) => !item.canonicalPending)),
    ).toEqual([]);
    const committed = {
      ...source,
      memoryWriteCount: 1,
      tools: source.tools.map((tool) => ({
        ...tool,
        status: ToolCallStatus.Success,
        detailedDisplay: 'full detail',
      })),
    };
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: committed,
      pending: false,
    });
    expect(
      items.every(
        (item) =>
          item.canonicalHistoryItem === committed &&
          item.canonicalPending === false,
      ),
    ).toBe(true);
    expect(snapshotCanonicalHistory(items)).toEqual([committed]);
    expect(snapshotCanonicalHistory(items)[0]).toBe(committed);
  });
  // 【補足】LLM プロバイダーによっては、次のバッチで同じツール呼び出し ID（callId）を再利用することがある。
  // そのとき後のバッチが前の履歴を上書きせず、first と second の 2 グループとも、元の順序で
  // スナップショットに残ることを確認する。途中で second が pending の間は first だけが確定扱いになる。
  it('keeps both original scheduler groups when a provider reuses a callId in the next batch', () => {
    const source = (
      id: number,
      batchId: string,
      text: string,
    ): Extract<HistoryItem, { type: 'tool_group' }> => ({
      id,
      type: 'tool_group',
      batchId,
      tools: [
        {
          callId: 'same-wire-id',
          name: 'replace',
          description: text,
          args: {
            file_path: '/owned/a',
            old_string: text,
            new_string: `${text}-after`,
          },
          status: ToolCallStatus.Success,
          resultDisplay: text,
          confirmationDetails: undefined,
        },
      ],
    });
    const first = source(-10, 'batch-first', 'first');
    const second = source(-11, 'batch-second', 'second');
    let items: readonly LiveHistoryItem[] = [];
    items = foldLiveEvent(items, {
      type: 'tool-start',
      id: 'same-wire-id',
      tool: 'replace',
      title: 'first',
    });
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: first,
      pending: false,
    });
    items = foldLiveEvent(items, {
      type: 'tool-end',
      id: 'same-wire-id',
      success: true,
      summary: 'ok',
    });
    expect(snapshotCanonicalHistory(items)).toEqual([first]);
    items = foldLiveEvent(items, {
      type: 'tool-start',
      id: 'same-wire-id',
      tool: 'replace',
      title: 'second',
    });
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: second,
      pending: true,
    });
    expect(
      snapshotCanonicalHistory(items.filter((item) => !item.canonicalPending)),
    ).toEqual([first]);
    items = foldLiveEvent(items, {
      type: 'tool-history',
      item: second,
      pending: false,
    });
    items = foldLiveEvent(items, {
      type: 'tool-end',
      id: 'same-wire-id',
      success: true,
      summary: 'ok',
    });
    expect(snapshotCanonicalHistory(items)).toEqual([first, second]);
    expect(snapshotCanonicalHistory(items).map((item) => item.id)).toEqual([
      -10, -11,
    ]);
  });
});
