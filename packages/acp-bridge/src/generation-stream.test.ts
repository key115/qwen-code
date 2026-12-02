/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: generation-stream.ts の GenerationStreamQueue（単一コンシューマー・
// 容量制限付きの非同期キュー）を検証するテスト。本体は session-control-plane.ts の生成ストリーム
// （HTTP リクエスト単位の補助生成）で使われ、子プロセスからのイベントを HTTP 応答側へ渡す。
// 容量超過・失敗・undefined 値・同時読み出しといった境界条件を確認する。
import { describe, expect, it } from 'vitest';
import { GenerationStreamQueue } from './generation-stream.js';

describe('GenerationStreamQueue', () => {
  // 【補足】容量 2 のキューに 3 件目を push すると false（拒否）になること、close() 後は
  // `for await` がバッファ済みの値を順番どおり読み切ってから終了することを確認する。
  it('delivers values in order and closes', async () => {
    const queue = new GenerationStreamQueue<number>(2);
    expect(queue.push(1)).toBe(true);
    expect(queue.push(2)).toBe(true);
    expect(queue.push(3)).toBe(false);
    queue.close();

    const values: number[] = [];
    for await (const value of queue) values.push(value);
    expect(values).toEqual([1, 2]);
  });

  // 【補足】値を待っている読み手（next() の Promise）が、fail() によってそのエラーで reject される
  // ことを確認する。これが無いと HTTP 側の消費ループが永久に待ち続ける。
  it('rejects a pending reader on failure', async () => {
    const queue = new GenerationStreamQueue<number>(1);
    const next = queue[Symbol.asyncIterator]().next();
    queue.fail(new Error('failed'));
    await expect(next).rejects.toThrow('failed');
  });

  // 【補足】値そのものが undefined でも「終了」と誤認されず、done: false の要素として届くことを確認する。
  it('delivers undefined values', async () => {
    const queue = new GenerationStreamQueue<number | undefined>(1);
    expect(queue.push(undefined)).toBe(true);
    queue.close();

    await expect(queue[Symbol.asyncIterator]().next()).resolves.toEqual({
      value: undefined,
      done: false,
    });
  });

  // 【補足】1 つ目の next() が待機中に 2 つ目の next() を呼ぶとエラーになり、しかも 1 つ目の待機は
  // 壊れずに後から push された値を受け取れること（取り残されない＝orphan にならない）を確認する。
  it('rejects a second concurrent reader without orphaning the first', async () => {
    const queue = new GenerationStreamQueue<number>(1);
    const iterator = queue[Symbol.asyncIterator]();
    const first = iterator.next();

    await expect(iterator.next()).rejects.toThrow(
      'supports only one pending reader',
    );
    expect(queue.push(1)).toBe(true);
    await expect(first).resolves.toEqual({ value: 1, done: false });
  });
});
