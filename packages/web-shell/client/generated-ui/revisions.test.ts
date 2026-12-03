/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '../adapters/types';
import { collectCardRevisions } from './revisions';

// 【補足】このファイルの役割: ./revisions.ts の collectCardRevisions() のテスト。
// モデルが Generated UI カードを作り直すと、新カードのツール結果 _meta['qwen/generated-ui'].revises に
// 旧カード ID が入る。会話メッセージ列からこれを集計し「旧カード ID → 置き換えた最新カードの位置
// （messageId, callId）」の Map を作れるかを検証する。結果は components/MessageList.tsx が使い、
// 古いカードに「新しい版があります」と表示するために利用される。

// 【補足】カード ID の形式（gc_ + 16〜64 文字）を満たすダミー ID を作る。例: card('a') → gc_aaaa…（22 文字）。
const card = (letter: string) => `gc_${letter.repeat(22)}`;

// 【補足】Generated UI カードを表示したツール呼び出し 1 件分のデータを作る。
// revises に旧カード ID を指定すると「改訂版」になる。bundled=false にすると requiredFeature が付かず、
// 同梱（bundled）の Generated UI ではない第三者の MCP App とみなされる（改訂の対象外）。
// `as const` は status を string ではなくリテラル型 'completed' として扱わせるための指定。
function cardTool(
  callId: string,
  cardId: string,
  revises?: string,
  bundled = true,
) {
  return {
    callId,
    toolName: 'mcp__generated-ui__generated_ui_show',
    status: 'completed' as const,
    rawOutput: {
      type: 'mcp_app',
      ...(bundled ? { requiredFeature: 'generated-ui' } : {}),
      serverName: 'generated-ui',
      resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
      html: '<main></main>',
      toolResult: {
        _meta: { 'qwen/generated-ui': { cardId, revises } },
      },
      toolArguments: {},
      fallbackText: 'Card',
    },
  };
}

// 【補足】ツール呼び出しをまとめた tool_group メッセージを作る。テストに必要な項目だけなので
// `as unknown as Message` で型を強制している（Java でいう無理なキャスト。テスト専用の手抜き）。
function group(id: string, ...tools: Array<ReturnType<typeof cardTool>>) {
  return { id, role: 'tool_group', tools } as unknown as Message;
}

describe('collectCardRevisions', () => {
  // 【補足】a を b が改訂し、その後 c が b を、d が a を改訂する。
  // a については後から現れた d（m-3 / call-4）が最新の置き換え先になり、b については c になる。
  // 「同じ旧カードを複数回改訂したら、最も後のものが勝つ」ことと、user メッセージが挟まっても
  // 集計に影響しないことを確認する。
  it('replaces an earlier card with the latest later card that revises it', () => {
    const revisions = collectCardRevisions([
      group('m-1', cardTool('call-1', card('a'))),
      { id: 'u-1', role: 'user', content: 'Add support' } as Message,
      group('m-2', cardTool('call-2', card('b'), card('a'))),
      group(
        'm-3',
        cardTool('call-3', card('c'), card('b')),
        cardTool('call-4', card('d'), card('a')),
      ),
    ]);
    expect([...revisions]).toEqual([
      [card('a'), { messageId: 'm-3', callId: 'call-4' }],
      [card('b'), { messageId: 'm-3', callId: 'call-3' }],
    ]);
  });

  // 【補足】無視すべき revises の例:
  //   - 存在しないカード（z）を指す / 後から現れるカード（c）を指す（過去にしか遡れない）
  //   - 自分自身（c → c）を指す / 改訂側が同梱でない（bundled=false）/ ID 形式でない文字列
  // 2 つ目のケースは「改訂される側」が同梱でない場合も対象外になることを確認する。
  // 第三者の App が他のカードを勝手に「古い」と表示させられないようにするためと考えられる【推測】。
  it('ignores unknown, later, own and non-bundled targets', () => {
    expect(
      collectCardRevisions([
        group('m-1', cardTool('call-1', card('a'), card('z'))),
        group('m-2', cardTool('call-2', card('b'), card('c'))),
        group('m-3', cardTool('call-3', card('c'), card('c'))),
        group('m-4', cardTool('call-4', card('d'), card('a'), false)),
        group('m-5', cardTool('call-5', card('e'), 'not-a-card')),
      ]).size,
    ).toBe(0);
    expect(
      collectCardRevisions([
        group('m-1', cardTool('call-1', card('a'), undefined, false)),
        group('m-2', cardTool('call-2', card('b'), card('a'))),
      ]).size,
    ).toBe(0);
  });
});
