/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./findings-coalescing.ts のテスト。report_findings ツール
// （レビュー指摘の一覧を報告するツール）は「後の報告がリスト全体を置き換える」契約なので、
// 画面履歴では最後のリストだけを表示し、それ以前は SUPERSEDED_FINDINGS_MESSAGE（1 行のマーカー）に畳む。
// coalesceFindingsHistoryItems() は履歴追加時（hooks/useHistoryManager.ts）に、
// recoalesceFindingsHistoryItems() は巻き戻し（rewind）時（session-rewind.ts）に使われる。
// 巻き戻しで新しい報告が消えたとき、畳まれた古いリストを復元できることが重要な検証点。
import { describe, expect, it } from 'vitest';
import type { FindingsResultDisplay } from '@qwen-code/qwen-code-core';
import type {
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import {
  SUPERSEDED_FINDINGS_MESSAGE,
  coalesceFindingsHistoryItems,
  recoalesceFindingsHistoryItems,
} from './findings-coalescing.js';

// 【補足】以下はテストデータを短く作るためのファクトリ関数群。
// findingsDisplay: 指摘 1 件入りの findings リスト表示 / findingsTool: report_findings の成功済み呼び出し
// toolGroup: それを 1 つ含む履歴項目 / userItem: ユーザー入力の履歴項目。
const findingsDisplay = (findingId: string): FindingsResultDisplay => ({
  type: 'findings_list',
  findings: [
    {
      id: findingId,
      severity: 'Critical',
      file: 'src/foo.ts',
      summary: 's',
      shortSummary: 's',
      failureScenario: 'f',
    },
  ],
});

const findingsTool = (
  callId: string,
  resultDisplay: IndividualToolCallDisplay['resultDisplay'],
): IndividualToolCallDisplay => ({
  callId,
  name: 'report_findings',
  description: 'Report findings',
  resultDisplay,
  status: ToolCallStatus.Success,
  confirmationDetails: undefined,
});

const toolGroup = (tool: IndividualToolCallDisplay): HistoryItemWithoutId => ({
  type: 'tool_group',
  tools: [tool],
});

const userItem = (text: string): HistoryItemWithoutId => ({
  type: 'user',
  text,
});

describe('coalesceFindingsHistoryItems', () => {
  // 【補足】2 回目の報告で 1 回目はマーカーに置き換わるが、元の表示は
  // supersededFindingsDisplay に退避されていること（後で復元するため）。
  // `Extract<Union, { type: 'tool_group' }>` はユニオン型から tool_group の型だけを取り出す型演算。
  it('keeps the superseded display on the tool so a rewind can restore it', () => {
    const original = findingsDisplay('R1-1');
    const items = [
      toolGroup(findingsTool('call-1', original)),
      toolGroup(findingsTool('call-2', findingsDisplay('R2-1'))),
    ];

    const coalesced = coalesceFindingsHistoryItems(items);

    const first = coalesced[0] as Extract<
      HistoryItemWithoutId,
      { type: 'tool_group' }
    >;
    expect(first.tools[0].resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
    expect(first.tools[0].supersededFindingsDisplay).toBe(original);
  });

  // 【補足】3 回目の報告で再び畳み直しても、退避済みの表示がマーカー文字列で上書きされず、
  // 最初の本物のリストのままであること（上書きされると復元できなくなる）。
  it('keeps the original display when a third report supersedes again', () => {
    const original = findingsDisplay('R1-1');
    const once = coalesceFindingsHistoryItems([
      toolGroup(findingsTool('call-1', original)),
      toolGroup(findingsTool('call-2', findingsDisplay('R2-1'))),
    ]);
    const twice = coalesceFindingsHistoryItems([
      ...once,
      toolGroup(findingsTool('call-3', findingsDisplay('R3-1'))),
    ]);

    const first = twice[0] as Extract<
      HistoryItemWithoutId,
      { type: 'tool_group' }
    >;
    expect(first.tools[0].resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
    expect(first.tools[0].supersededFindingsDisplay).toBe(original);
  });
});

describe('recoalesceFindingsHistoryItems', () => {
  // 【補足】巻き戻しで 2 回目の報告が履歴から切り落とされた場合、1 回目のリストが
  // 最新になるので、マーカーから元の表示へ戻すこと。
  it('restores a superseded display whose replacing call was truncated away', () => {
    const original = findingsDisplay('R1-1');
    const coalesced = coalesceFindingsHistoryItems([
      userItem('first prompt'),
      toolGroup(findingsTool('call-1', original)),
      userItem('second prompt'),
      toolGroup(findingsTool('call-2', findingsDisplay('R2-1'))),
    ]);

    // The rewind slice: everything before the second user item.
    // 巻き戻し後の履歴: 2 つ目のユーザー入力より前のすべて。
    const truncated = coalesced.slice(0, 2);
    const repaired = recoalesceFindingsHistoryItems(truncated);

    const restored = repaired[1] as Extract<
      HistoryItemWithoutId,
      { type: 'tool_group' }
    >;
    expect(restored.tools[0].resultDisplay).toBe(original);
    expect(restored.tools[0].supersededFindingsDisplay).toBeUndefined();
  });

  // 【補足】両方の報告が残っている場合は、再計算しても 1 回目はマーカーのまま、2 回目だけ表示。
  it('keeps only the last list when both reports survive the truncation', () => {
    const first = findingsDisplay('R1-1');
    const second = findingsDisplay('R2-1');
    const coalesced = coalesceFindingsHistoryItems([
      toolGroup(findingsTool('call-1', first)),
      userItem('prompt'),
      toolGroup(findingsTool('call-2', second)),
    ]);

    const repaired = recoalesceFindingsHistoryItems(coalesced);

    const repairedFirst = repaired[0] as Extract<
      HistoryItemWithoutId,
      { type: 'tool_group' }
    >;
    const repairedSecond = repaired[2] as Extract<
      HistoryItemWithoutId,
      { type: 'tool_group' }
    >;
    expect(repairedFirst.tools[0].resultDisplay).toBe(
      SUPERSEDED_FINDINGS_MESSAGE,
    );
    expect(repairedFirst.tools[0].supersededFindingsDisplay).toBe(first);
    expect(repairedSecond.tools[0].resultDisplay).toBe(second);
  });

  // 【補足】変更不要なら同じ配列インスタンスを返す（toBe は参照の同一性を比較）。
  // React の状態更新で無駄な再描画を起こさないための最適化。
  it('returns the input unchanged when nothing is superseded', () => {
    const items = [
      userItem('prompt'),
      toolGroup(findingsTool('call-1', findingsDisplay('R1-1'))),
    ];
    expect(recoalesceFindingsHistoryItems(items)).toBe(items);
  });

  // 【補足】退避データを持たないマーカー（例: 古い形式で保存された履歴）は復元しようがないので、
  // 触らずにそのまま返すこと。
  it('leaves a marker without a carried display alone', () => {
    const items = [
      toolGroup({
        ...findingsTool('call-1', SUPERSEDED_FINDINGS_MESSAGE),
      }),
    ];
    expect(recoalesceFindingsHistoryItems(items)).toBe(items);
  });
});
