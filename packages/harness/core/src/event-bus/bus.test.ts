/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bus.ts の QueryEventBus（1 回の query 内で発生するイベントを
// 各ハンドラー（conversation / llm / tool / query）へ配送するイベントバス）のテスト。
// 検証している配送の約束:
//   1. 同じ購読者・同じ queryId のイベントは publish 順に「直列」で配送される（前の処理の完了を待つ）。
//   2. 別の query や別の購読者は、遅い購読者に足止めされない（直列化の単位は「購読者名 + queryId」）。
//   3. queryId 指定の購読は該当 query のイベントだけを受け取り、例外を投げたリスナーは
//      handler.failed イベントとして報告される。
import { describe, expect, it } from 'vitest';
import { createBusEvent, QueryEventBus } from './bus.js';
import type { AnyBusEvent } from './events.js';
import type { AnyHandleResult } from './results.js';

// 【補足】createBusEvent に渡す共通部分（エンベロープ）。sessionId は固定、queryId だけ変える。
const base = (queryId: string) => ({ sessionId: 's', queryId });

// 【補足】ハンドラーが返す「結果なし」の値。subscribe のコールバックは HandleResult を返す契約なので用意している。
const NO_RESULT: AnyHandleResult = {
  source: 'conversation',
  result: undefined,
};

// 【補足】外から resolve できる Promise（deferred）を作るヘルパー。ハンドラーをわざと途中で
// 待たせ、その間に後続イベントが追い越さないかを確かめるために使う。
// `let resolve!:` の `!` は「コールバック内で必ず代入される」ことを TS に伝える明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// 【補足】setImmediate を 1 回待つことで、バス内部の Promise チェーン（マイクロタスク）を消化させる。
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('QueryEventBus', () => {
  // 【補足】1 つ目の tool.cancel のハンドラーを gate で止めている間は、2 つ目の tool.settled は
  // 開始すらしない（'start tool.cancel' だけ）。gate を開けると end → 次の start の順に進む。
  it('delivers one subscriber’s events of a query serially in publish order', async () => {
    const bus = new QueryEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe(
      'conversation',
      ['tool.cancel', 'tool.settled'],
      async (e) => {
        seen.push(`start ${e.type}`);
        if (e.type === 'tool.cancel') await gate.promise;
        seen.push(`end ${e.type}`);
        return NO_RESULT;
      },
    );
    bus.publish(
      createBusEvent('tool.cancel', base('q1'), { reason: 'refusal' }),
    );
    bus.publish(
      createBusEvent('tool.settled', base('q1'), {
        toolUseIds: [],
        permissionDenialCount: 0,
        hasUnknownOutcomes: false,
        stopRequested: false,
        bounded: true,
      }),
    );
    await flush();
    expect(seen).toEqual(['start tool.cancel']);
    gate.resolve();
    await flush();
    expect(seen).toEqual([
      'start tool.cancel',
      'end tool.cancel',
      'start tool.settled',
      'end tool.settled',
    ]);
  });

  // 【補足】q1 の conversation 購読者が止まっていても、q2 の conversation と、別購読者 tool の
  // q1/q2 は先に処理される。並び順は保証されないので sort して比較し、最後に q1 の conversation が届く。
  // `seen.at(-1)` は配列の末尾要素（Java の list.get(size-1) に相当）。
  it('does not block another query or another subscriber', async () => {
    const bus = new QueryEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe('conversation', ['tool.cancel'], async (e) => {
      if (e.queryId === 'q1') await gate.promise;
      seen.push(`conversation ${e.queryId}`);
      return NO_RESULT;
    });
    bus.subscribe('tool', ['tool.cancel'], (e) => {
      seen.push(`tool ${e.queryId}`);
      return NO_RESULT;
    });
    bus.publish(
      createBusEvent('tool.cancel', base('q1'), { reason: 'refusal' }),
    );
    bus.publish(
      createBusEvent('tool.cancel', base('q2'), { reason: 'refusal' }),
    );
    await flush();
    expect([...seen].sort()).toEqual(['conversation q2', 'tool q1', 'tool q2']);
    gate.resolve();
    await flush();
    expect(seen.at(-1)).toBe('conversation q1');
  });

  // 【補足】queryId: 'q1' で購読した llm リスナーは q2 のイベントを受け取らず、q1 のイベントで例外を
  // 投げる。その例外は handler.failed イベント（source / eventType / error と roundId を含む）として
  // 'query' 購読者に届く。第 4 引数の 'r' / 'r1' は roundId（推論ラウンドの識別子）。
  it('routes by queryId and reports a throwing listener as handler.failed', async () => {
    const bus = new QueryEventBus();
    const failures: AnyBusEvent[] = [];
    const error = new Error('boom');
    bus.subscribe(
      'llm',
      ['llm.request'],
      () => {
        throw error;
      },
      { queryId: 'q1' },
    );
    bus.subscribe('query', ['handler.failed'], (e) => {
      failures.push(e);
      return NO_RESULT;
    });
    bus.publish(
      createBusEvent(
        'llm.request',
        base('q2'),
        { reason: 'initial', requestIndex: 1 },
        'r',
      ),
    );
    bus.publish(
      createBusEvent(
        'llm.request',
        base('q1'),
        { reason: 'initial', requestIndex: 1 },
        'r1',
      ),
    );
    await flush();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      queryId: 'q1',
      roundId: 'r1',
      data: { source: 'llm', eventType: 'llm.request', error },
    });
  });
});
