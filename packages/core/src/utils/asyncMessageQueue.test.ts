/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { AsyncMessageQueue } from './asyncMessageQueue.js';

// 【補足】このファイルの役割: asyncMessageQueue.ts の AsyncMessageQueue（同期的な FIFO キュー）の単体テスト。
// このキューは packages/core/src/agents/runtime/agent-interactive.ts で、対話型サブエージェントへ届いた
// メッセージを溜めておき、エージェントのループ側で取り出すために使われる。
// 検証している契約: FIFO 順序 / 空なら null（ブロックしない）/ drain() 後の追加は黙って破棄 /
// drain() 前に積まれた要素は drain() 後も取り出せる / size・isDrained の値。

describe('AsyncMessageQueue', () => {
  it('should dequeue items in FIFO order', () => {
    const queue = new AsyncMessageQueue<string>();
    queue.enqueue('a');
    queue.enqueue('b');
    queue.enqueue('c');

    expect(queue.dequeue()).toBe('a');
    expect(queue.dequeue()).toBe('b');
    expect(queue.dequeue()).toBe('c');
  });

  it('should return null when empty', () => {
    const queue = new AsyncMessageQueue<string>();
    expect(queue.dequeue()).toBeNull();
  });

  // 【補足】drain() は「これ以上追加しない」宣言であって、既存要素の破棄ではない。
  // 終了時に溜まっていたメッセージを取りこぼさないために、この挙動が重要。
  it('should return remaining items then null after drain()', () => {
    const queue = new AsyncMessageQueue<string>();
    queue.enqueue('x');
    queue.enqueue('y');

    queue.drain();

    expect(queue.dequeue()).toBe('x');
    expect(queue.dequeue()).toBe('y');
    expect(queue.dequeue()).toBeNull();
  });

  it('should silently drop items enqueued after drain()', () => {
    const queue = new AsyncMessageQueue<string>();
    queue.drain();
    queue.enqueue('dropped');

    expect(queue.size).toBe(0);
  });

  it('should track size accurately', () => {
    const queue = new AsyncMessageQueue<number>();
    expect(queue.size).toBe(0);

    queue.enqueue(1);
    queue.enqueue(2);
    expect(queue.size).toBe(2);

    queue.dequeue();
    expect(queue.size).toBe(1);
  });

  it('should report isDrained correctly', () => {
    const queue = new AsyncMessageQueue<string>();
    expect(queue.isDrained).toBe(false);

    queue.drain();
    expect(queue.isDrained).toBe(true);
  });

  it('should handle multiple sequential enqueue-dequeue cycles', () => {
    const queue = new AsyncMessageQueue<number>();

    for (let i = 0; i < 5; i++) {
      queue.enqueue(i);
      expect(queue.dequeue()).toBe(i);
    }
  });
});
