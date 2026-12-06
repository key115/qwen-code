/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { Stream } from './stream.js';

// 【補足】このファイルの役割: stream.ts の Stream<T> クラスのテスト。
// Stream は「生産者が enqueue() で値を押し込み、消費者が for await...of で取り出す」非同期キュー
// （AsyncIterator 実装）。Java でいう BlockingQueue を async/await で使う感覚に近い。
//   - enqueue(v): 値を追加。待機中（parked）の読み手がいれば起こす
//   - done(): 終了を通知。error(e): 読み手に例外を伝える
//   - 1 回しか反復できない。途中で break すると return() が呼ばれ、コンストラクタに渡したコールバックが実行される
// tools/streaming-tool-executor.ts などで、ツール実行結果を逐次受け渡すのに使われる。
describe('Stream', () => {
  it('delivers enqueued values in order', async () => {
    const stream = new Stream<number>();
    stream.enqueue(1);
    stream.enqueue(2);
    stream.enqueue(3);
    stream.done();

    const results: number[] = [];
    for await (const v of stream) {
      results.push(v);
    }
    expect(results).toEqual([1, 2, 3]);
  });

  it('delivers values pushed after iteration begins', async () => {
    const stream = new Stream<string>();

    // Push asynchronously
    // 非同期に値を投入する（読み手が先に待機している状態を作る）
    setTimeout(() => {
      stream.enqueue('a');
      stream.enqueue('b');
      stream.done();
    }, 10);

    const results: string[] = [];
    for await (const v of stream) {
      results.push(v);
    }
    expect(results).toEqual(['a', 'b']);
  });

  it('returns done when stream is completed before iteration', async () => {
    const stream = new Stream<number>();
    stream.done();

    const result = await stream.next();
    expect(result).toEqual({ done: true, value: undefined });
  });

  it('propagates error to consumer', async () => {
    const stream = new Stream<number>();
    const err = new Error('test error');

    setTimeout(() => {
      stream.error(err);
    }, 10);

    await expect(async () => {
      for await (const _v of stream) {
        // should not reach here
        // ここには到達しないはず
      }
    }).rejects.toThrow('test error');
  });

  it('propagates error set before iteration', async () => {
    const stream = new Stream<number>();
    const err = new Error('pre-set error');
    stream.error(err);

    await expect(stream.next()).rejects.toThrow('pre-set error');
  });

  // 【補足】キューの値は取り出すと消えるため、2 つの消費者が同時に反復すると値を奪い合ってしまう。
  // それを防ぐため 2 回目の [Symbol.asyncIterator]()（for await が内部で呼ぶメソッド）は例外にする。
  it('prevents double iteration', () => {
    const stream = new Stream<number>();
    stream[Symbol.asyncIterator](); // first call （1 回目の呼び出し）

    expect(() => stream[Symbol.asyncIterator]()).toThrow(
      'Stream can only be iterated once',
    );
  });

  // 【補足】for await を break で抜けると、JavaScript は自動的にイテレーターの return() を呼ぶ。
  // そのときコンストラクタに渡したコールバックが呼ばれ、生産者側が後始末（処理の中断など）をできる。
  it('calls returned callback on early return', async () => {
    let returnedCalled = false;
    const stream = new Stream<number>(() => {
      returnedCalled = true;
    });

    stream.enqueue(1);
    stream.enqueue(2);
    stream.enqueue(3);

    // Iterate and break after first value
    // 最初の値を受け取ったら break する
    for await (const _v of stream) {
      break;
    }

    expect(returnedCalled).toBe(true);
  });

  it('handles rapid enqueue/dequeue cycles', async () => {
    const stream = new Stream<number>();
    const count = 100;

    // Producer: enqueue values with microtask delays
    // 生産者: マイクロタスク分の遅延を挟みながら値を投入する
    // 【補足】`void (async () => {...})()` は非同期関数を即時実行し、その Promise を意図的に待たない書き方。
    // 読み手の待機と書き手の投入が細かく交互に起きても、値の欠落や順序の乱れがないことを確認する。
    void (async () => {
      for (let i = 0; i < count; i++) {
        stream.enqueue(i);
        await Promise.resolve(); // yield to microtask queue （マイクロタスクキューに制御を譲る）
      }
      stream.done();
    })();

    const results: number[] = [];
    for await (const v of stream) {
      results.push(v);
    }
    expect(results).toHaveLength(count);
    expect(results).toEqual(Array.from({ length: count }, (_, i) => i));
  });

  it('return() marks stream as done', async () => {
    const stream = new Stream<number>();
    stream.enqueue(1);

    // Consume one value
    // 値を 1 つ消費する
    const first = await stream.next();
    expect(first).toEqual({ done: false, value: 1 });

    // Manually return
    // 手動で return() を呼ぶ
    const ret = await stream.return();
    expect(ret).toEqual({ done: true, value: undefined });

    // Subsequent next() should return done
    // 以降の next() は done を返すはず
    const after = await stream.next();
    expect(after).toEqual({ done: true, value: undefined });
  });

  it('wakes parked reader when enqueue is called', async () => {
    const stream = new Stream<string>();

    // Start reading before any enqueue — reader parks
    // 値の投入前に読み始める — 読み手は待機状態（park）になる
    // 【補足】以下 3 つのテストは、待機中の読み手が enqueue / done / error のいずれでも
    // 確実に起こされる（Promise が解決・拒否される）こと、つまり永久に待ち続けないことを確認する。
    const readPromise = stream.next();

    // Now enqueue
    // ここで値を投入する
    stream.enqueue('wakeup');

    const result = await readPromise;
    expect(result).toEqual({ done: false, value: 'wakeup' });
  });

  it('wakes parked reader on done()', async () => {
    const stream = new Stream<string>();

    const readPromise = stream.next();
    stream.done();

    const result = await readPromise;
    expect(result).toEqual({ done: true, value: undefined });
  });

  it('wakes parked reader on error()', async () => {
    const stream = new Stream<string>();

    const readPromise = stream.next();
    stream.error(new Error('async error'));

    await expect(readPromise).rejects.toThrow('async error');
  });
});
