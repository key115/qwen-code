/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createBusEvent, LoopEventBus } from './bus.js';
import type { AnyBusEvent } from './events.js';

// 【補足】このファイルの役割: イベント駆動エージェントループの配信基盤 LoopEventBus
// （packages/core/src/event-bus/bus.ts）の単体テスト。
// バスは packages/core/src/event-bus/runtime.ts の createLoopEventRuntime() で生成され、
// Conversation/Llm/Tool の各ハンドラーがここで publish/subscribe する。
// 主な検証観点:
//   1. 同じ購読名（name、既定は source）× 同じ runId のイベントは発行順に 1 件ずつ直列配信される
//   2. 別の runId や別の購読名は互いを待たない（並行に進む）
//   3. リスナーの例外は handler.failed イベントとして通知される（無限再帰はしない）
//   4. 配信チェーンの Map が完了後に空になり、メモリリークしない

// 【補足】テスト用イベントの共通部分（runId と promptId）を作るヘルパー。
const base = (runId: string) => ({ runId, promptId: 'p' });

// 【補足】外部から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// リスナーを「ゲート」で止めておき、任意のタイミングで再開させて順序を観測するために使う。
// `let resolve!:` の `!` は「代入前に使われない」ことをコンパイラに約束する明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// 【補足】setImmediate を待つことで、それまでに積まれたマイクロタスク（Promise の then 連鎖）を
// 一通り消化させる。バスの配信は Promise チェーン上で非同期に行われるため、検証前に必要。
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('LoopEventBus', () => {
  // 【補足】1 つ目のリスナー処理（tool.cancel）がゲートで止まっている間、同じ購読者・同じ run の
  // 次のイベント（tool.settled）は開始されないことを確認する。ゲート解放後に発行順で完了する。
  it('delivers one subscriber’s events of a run serially in publish order', async () => {
    const bus = new LoopEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe(
      'conversation',
      ['tool.cancel', 'tool.settled'],
      async (e) => {
        seen.push(`start ${e.type}`);
        if (e.type === 'tool.cancel') await gate.promise;
        seen.push(`end ${e.type}`);
      },
    );
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    bus.publish(createBusEvent('tool.settled', base('r1'), { round: 1 }));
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

  // 【補足】conversation 購読者の r1 処理が止まっていても、同じ購読者の r2 と、別購読者（tool）の
  // r1/r2 は先に配信されることを確認する。直列化の単位が「購読名 × runId」であることの検証。
  it('does not block another run or another subscriber', async () => {
    const bus = new LoopEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe('conversation', ['loop.cancelled'], async (e) => {
      if (e.runId === 'r1') await gate.promise;
      seen.push(`conversation ${e.runId}`);
    });
    bus.subscribe('tool', ['loop.cancelled'], (e) => {
      seen.push(`tool ${e.runId}`);
    });
    bus.publish(
      createBusEvent('loop.cancelled', base('r1'), { reason: 'abort' }),
    );
    bus.publish(
      createBusEvent('loop.cancelled', base('r2'), { reason: 'abort' }),
    );
    await flush();
    expect([...seen].sort()).toEqual(['conversation r2', 'tool r1', 'tool r2']);
    gate.resolve();
    await flush();
    expect(seen.at(-1)).toBe('conversation r1');
  });

  // 【補足】runId: 'r1' を指定した購読は r2 のイベントを受け取らない（ルーティング）。
  // r1 のイベントでリスナーが throw すると、source・元のイベント種別・エラー・round を載せた
  // handler.failed が発行され、loop 側の購読者が受け取ることを確認する。
  it('routes by runId and reports a throwing listener as handler.failed', async () => {
    const bus = new LoopEventBus();
    const failures: AnyBusEvent[] = [];
    const error = new Error('boom');
    bus.subscribe(
      'llm',
      ['loop.cancelled'],
      () => {
        throw error;
      },
      { runId: 'r1' },
    );
    bus.subscribe('loop', ['handler.failed'], (e) => {
      failures.push(e);
    });
    bus.publish(
      createBusEvent('loop.cancelled', base('r2'), { reason: 'abort' }),
    );
    bus.publish(
      createBusEvent('loop.cancelled', base('r1'), { reason: 'abort' }, 3),
    );
    await flush();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      runId: 'r1',
      round: 3,
      data: { source: 'llm', eventType: 'loop.cancelled', error },
    });
  });

  // 【補足】購読時に指定したイベント種別以外（ここでは loop.cancelled）は配信されないことを確認する。
  it('only delivers subscribed event types', async () => {
    const bus = new LoopEventBus();
    const seen: string[] = [];
    bus.subscribe('tool', ['tool.cancel'], (e) => {
      seen.push(e.type);
    });
    bus.publish(
      createBusEvent('loop.cancelled', base('r1'), { reason: 'abort' }),
    );
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    await flush();
    expect(seen).toEqual(['tool.cancel']);
  });

  // 【補足】subscribe の戻り値（購読解除関数）を呼んだ後は配信されないことを確認する。
  it('stops delivering after unsubscribe', async () => {
    const bus = new LoopEventBus();
    const seen: string[] = [];
    const off = bus.subscribe('tool', ['tool.cancel'], (e) => {
      seen.push(e.type);
    });
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    await flush();
    off();
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    await flush();
    expect(seen).toEqual(['tool.cancel']);
  });

  // 【補足】publish 時に eventId（randomUUID）が自動付与されること、round を渡さなければ
  // round プロパティ自体が付かないこと（createBusEvent の条件付きスプレッド）を確認する。
  it('assigns an eventId on publish and keeps round optional', async () => {
    const bus = new LoopEventBus();
    const seen: AnyBusEvent[] = [];
    bus.subscribe('loop', ['loop.started'], (e) => {
      seen.push(e);
    });
    bus.publish(createBusEvent('loop.started', base('r1'), { promptId: 'p' }));
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0].eventId).toBeTruthy();
    expect(seen[0].round).toBeUndefined();
    expect(seen[0].promptId).toBe('p');
  });

  // 【補足】handler.failed のリスナー自身が throw した場合、さらに handler.failed を発行すると
  // 無限ループになるため、ログ出力のみで再発行しない（reportFailure の分岐）ことを確認する。
  it('does not republish handler.failed when its own listener throws', async () => {
    const bus = new LoopEventBus();
    let deliveries = 0;
    bus.subscribe('loop', ['handler.failed'], () => {
      deliveries += 1;
      throw new Error('failure handler failed');
    });
    bus.publish(
      createBusEvent('handler.failed', base('r1'), {
        source: 'llm',
        eventType: 'loop.cancelled',
        error: new Error('original'),
      }),
    );
    await flush();
    await flush();
    expect(deliveries).toBe(1);
  });

  // 【補足】source が同じ 'tool' でも name が異なれば別チェーンになり、a が止まっていても b は配信される。
  // 直列化キーが source ではなく name であることの検証。
  it('serializes by name independently of source', async () => {
    const bus = new LoopEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe(
      'tool',
      ['tool.cancel'],
      async () => {
        seen.push('a-start');
        await gate.promise;
        seen.push('a-end');
      },
      { name: 'a' },
    );
    bus.subscribe(
      'tool',
      ['tool.cancel'],
      () => {
        seen.push('b');
      },
      { name: 'b' },
    );
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    await flush();
    expect(seen).toContain('b');
    expect(seen).not.toContain('a-end');
    gate.resolve();
    await flush();
    expect(seen.at(-1)).toBe('a-end');
  });

  // 【補足】呼び出し側が eventId を指定した場合は上書きせずそのまま使う（`??` による既定値）ことを確認する。
  it('preserves a caller-supplied eventId', async () => {
    const bus = new LoopEventBus();
    const seen: AnyBusEvent[] = [];
    bus.subscribe('loop', ['loop.started'], (e) => {
      seen.push(e);
    });
    bus.publish({
      ...createBusEvent('loop.started', base('r1'), { promptId: 'p' }),
      eventId: 'fixed-id',
    });
    await flush();
    expect(seen[0].eventId).toBe('fixed-id');
  });

  // 【補足】50 個の run にイベントを配信した後、内部の chains Map が空に戻ることを確認する。
  // 完了したチェーンを削除しないと run ごとにエントリが残り続けメモリリークになる。
  // private フィールドを読むため `as unknown as {...}` で型を強制変換している（テスト専用の抜け道）。
  it('drains the delivery chain map after settling', async () => {
    const bus = new LoopEventBus();
    bus.subscribe('loop', ['loop.started'], () => {});
    for (let i = 0; i < 50; i++) {
      bus.publish(
        createBusEvent('loop.started', base(`r${i}`), { promptId: 'p' }),
      );
    }
    await flush();
    await flush();
    const chains = (bus as unknown as { chains: Map<string, unknown> }).chains;
    expect(chains.size).toBe(0);
  });

  // 【補足】handler.failed に元イベントの promptId が引き継がれることを確認する（失敗の追跡用）。
  it('propagates promptId onto handler.failed', async () => {
    const bus = new LoopEventBus();
    const failures: AnyBusEvent[] = [];
    bus.subscribe('llm', ['loop.cancelled'], () => {
      throw new Error('boom');
    });
    bus.subscribe('loop', ['handler.failed'], (e) => {
      failures.push(e);
    });
    bus.publish(
      createBusEvent(
        'loop.cancelled',
        { runId: 'r1', promptId: 'prompt-9' },
        { reason: 'abort' },
      ),
    );
    await flush();
    expect(failures).toHaveLength(1);
    expect(failures[0].promptId).toBe('prompt-9');
  });

  // 【補足】source が異なる（tool と llm）でも name が同じなら 1 本のチェーンで直列化され、
  // 完了後にチェーンが削除されることを確認する。
  it('serializes subscriptions sharing a name and drains the chain after settling', async () => {
    const bus = new LoopEventBus();
    const gate = deferred();
    const seen: string[] = [];
    bus.subscribe(
      'tool',
      ['tool.cancel'],
      async () => {
        seen.push('first-start');
        await gate.promise;
        seen.push('first-end');
      },
      { name: 'shared' },
    );
    bus.subscribe(
      'llm',
      ['tool.cancel'],
      () => {
        seen.push('second');
      },
      { name: 'shared' },
    );
    bus.publish(
      createBusEvent('tool.cancel', base('r1'), { reason: 'refusal' }),
    );
    await flush();
    // The shared chain is held by the first listener; the second cannot overtake.
    //
    // 日本語
    // 共有チェーンは最初のリスナーが実行中なので、2番目のリスナーは先に進めません。
    expect(seen).toEqual(['first-start']);
    gate.resolve();
    await flush();
    expect(seen).toEqual(['first-start', 'first-end', 'second']);
    const chains = (bus as unknown as { chains: Map<string, unknown> }).chains;
    expect(chains.size).toBe(0);
  });
});
