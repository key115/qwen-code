/**
 * Unit tests for Stream class
 * Tests producer-consumer patterns and async iteration
 *
 * 日本語
 * Stream クラスの単体テスト。
 * プロデューサー／コンシューマー（producer-consumer）パターンと非同期イテレーションを検証する。
 */

// 【補足】このファイルの役割: src/utils/Stream.ts の Stream<T> を検証する。
// Stream は「値を enqueue する側（プロデューサー）」と「for await で読む側（コンシューマー）」を
// つなぐ非同期キュー。Java の BlockingQueue + Iterator に近いが、ブロックせず Promise で待つ。
// SDK では CLI 子プロセスから届くメッセージを Query 経由で利用者に渡す経路などで使われる【推測】。
// next() は { value, done } 形式の IteratorResult を返す（JS の非同期イテレーター・プロトコル）。

import { describe, it, expect, beforeEach } from 'vitest';
import { Stream } from '../../src/utils/Stream.js';

describe('Stream', () => {
  let stream: Stream<string>;

  beforeEach(() => {
    stream = new Stream<string>();
  });

  describe('Producer-Consumer Patterns', () => {
    it('should deliver enqueued value immediately to waiting consumer', async () => {
      // Start consumer (waits for value)
      // コンシューマーを先に開始する（値が来るまで待機）
      const consumerPromise = stream.next();

      // Producer enqueues value
      // プロデューサーが値を投入する
      stream.enqueue('hello');

      // Consumer should receive value immediately
      // 待機中のコンシューマーはすぐに値を受け取るはず
      const result = await consumerPromise;
      expect(result).toEqual({ value: 'hello', done: false });
    });

    it('should buffer values when consumer is slow', async () => {
      // Producer enqueues multiple values
      // プロデューサーが複数の値を投入する（まだ誰も読んでいない）
      stream.enqueue('first');
      stream.enqueue('second');
      stream.enqueue('third');

      // Consumer reads buffered values
      // コンシューマーはバッファに溜まった値を投入順（FIFO）に読む
      expect(await stream.next()).toEqual({ value: 'first', done: false });
      expect(await stream.next()).toEqual({ value: 'second', done: false });
      expect(await stream.next()).toEqual({ value: 'third', done: false });
    });

    it('should handle fast producer and fast consumer', async () => {
      const values: string[] = [];

      // Produce and consume simultaneously
      // 生産と消費を同時に行う
      // 【補足】(async () => {...})() は即時実行の async 関数。読み取りループを裏で走らせつつ Promise を保持する。
      const consumerPromise = (async () => {
        for (let i = 0; i < 3; i++) {
          const result = await stream.next();
          if (!result.done) {
            values.push(result.value);
          }
        }
      })();

      stream.enqueue('a');
      stream.enqueue('b');
      stream.enqueue('c');

      await consumerPromise;
      expect(values).toEqual(['a', 'b', 'c']);
    });

    it('should handle async iteration with for await loop', async () => {
      const values: string[] = [];

      // Start consumer
      // コンシューマーを開始（for await は Stream[Symbol.asyncIterator] を使う）
      const consumerPromise = (async () => {
        for await (const value of stream) {
          values.push(value);
        }
      })();

      // Producer enqueues and completes
      // プロデューサーが値を投入してから完了を通知する（done() でループが終了する）
      stream.enqueue('x');
      stream.enqueue('y');
      stream.enqueue('z');
      stream.done();

      await consumerPromise;
      expect(values).toEqual(['x', 'y', 'z']);
    });
  });

  // 【補足】done() による終了通知の振る舞い。待機中・バッファ残りあり・複数回呼び出しを検証する。
  describe('Stream Completion', () => {
    it('should signal completion when done() is called', async () => {
      stream.done();
      const result = await stream.next();
      expect(result).toEqual({ done: true, value: undefined });
    });

    it('should complete waiting consumer immediately', async () => {
      const consumerPromise = stream.next();
      stream.done();
      const result = await consumerPromise;
      expect(result).toEqual({ done: true, value: undefined });
    });

    it('should allow done() to be called multiple times', async () => {
      stream.done();
      stream.done();
      stream.done();

      const result = await stream.next();
      expect(result).toEqual({ done: true, value: undefined });
    });

    it('should allow enqueuing to completed stream (no check in reference)', async () => {
      stream.done();
      // Reference version doesn't check for done in enqueue
      // 参照実装は enqueue 時に完了済みかをチェックしない
      // 【補足】「reference」はこの Stream の元になった実装（他 SDK の同名クラス）を指すと思われる【推測】。
      // 挙動を意図的に揃えていることをテストで固定している。
      stream.enqueue('value');
      // Verify value was enqueued by reading it
      // 読み出して値が投入されたことを確認する
      expect(await stream.next()).toEqual({ value: 'value', done: false });
    });

    it('should deliver buffered values before completion', async () => {
      stream.enqueue('first');
      stream.enqueue('second');
      stream.done();

      expect(await stream.next()).toEqual({ value: 'first', done: false });
      expect(await stream.next()).toEqual({ value: 'second', done: false });
      expect(await stream.next()).toEqual({ done: true, value: undefined });
    });
  });

  // 【補足】error() によるエラー伝播。待機中のコンシューマーは reject され、
  // バッファに残っている値はエラーより先に読み出せることを検証する。
  describe('Error Handling', () => {
    it('should propagate error to waiting consumer', async () => {
      const consumerPromise = stream.next();
      const error = new Error('Stream error');
      stream.error(error);

      await expect(consumerPromise).rejects.toThrow('Stream error');
    });

    it('should throw error on next read after error is set', async () => {
      const error = new Error('Test error');
      stream.error(error);

      await expect(stream.next()).rejects.toThrow('Test error');
    });

    it('should allow enqueuing to stream with error (no check in reference)', async () => {
      stream.error(new Error('Error'));
      // Reference version doesn't check for error in enqueue
      // 参照実装は enqueue 時にエラー状態かをチェックしない
      stream.enqueue('value');
      // Verify value was enqueued by reading it
      // 読み出して値が投入されたことを確認する
      expect(await stream.next()).toEqual({ value: 'value', done: false });
    });

    it('should store last error (reference overwrites)', async () => {
      const firstError = new Error('First');
      const secondError = new Error('Second');

      stream.error(firstError);
      stream.error(secondError);

      await expect(stream.next()).rejects.toThrow('Second');
    });

    it('should deliver buffered values before throwing error', async () => {
      stream.enqueue('buffered');
      stream.error(new Error('Stream error'));

      expect(await stream.next()).toEqual({ value: 'buffered', done: false });
      await expect(stream.next()).rejects.toThrow('Stream error');
    });
  });

  describe('State Properties', () => {
    it('should track error state', () => {
      expect(stream.hasError).toBeUndefined();
      stream.error(new Error('Test'));
      expect(stream.hasError).toBeInstanceOf(Error);
      expect(stream.hasError?.message).toBe('Test');
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty stream', async () => {
      stream.done();
      const result = await stream.next();
      expect(result.done).toBe(true);
    });

    it('should handle single value', async () => {
      stream.enqueue('only');
      stream.done();

      expect(await stream.next()).toEqual({ value: 'only', done: false });
      expect(await stream.next()).toEqual({ done: true, value: undefined });
    });

    // 【補足】setImmediate で毎回イベントループに処理を返しながら 100 回投入し、
    // 生産と消費が交互に進んでも取りこぼし・順序の乱れがないことを確認する。
    it('should handle rapid enqueue-dequeue cycles', async () => {
      const numberStream = new Stream<number>();
      const iterations = 100;
      const values: number[] = [];

      const producer = async (): Promise<void> => {
        for (let i = 0; i < iterations; i++) {
          numberStream.enqueue(i);
          await new Promise((resolve) => setImmediate(resolve));
        }
        numberStream.done();
      };

      const consumer = async (): Promise<void> => {
        for await (const value of numberStream) {
          values.push(value);
        }
      };

      await Promise.all([producer(), consumer()]);
      expect(values).toHaveLength(iterations);
      expect(values[0]).toBe(0);
      expect(values[iterations - 1]).toBe(iterations - 1);
    });
  });

  describe('TypeScript Types', () => {
    it('should handle different value types', async () => {
      const numberStream = new Stream<number>();
      numberStream.enqueue(42);
      numberStream.done();

      const result = await numberStream.next();
      expect(result.value).toBe(42);

      const objectStream = new Stream<{ id: number; name: string }>();
      objectStream.enqueue({ id: 1, name: 'test' });
      objectStream.done();

      const objectResult = await objectStream.next();
      expect(objectResult.value).toEqual({ id: 1, name: 'test' });
    });
  });

  // 【補足】return() は非同期イテレーターの中断用メソッド（for await を break したときにも呼ばれる）。
  // 待機中の next() を解放しないと、await した側が永遠に止まる（ハングする）ため検証している。
  describe('return() cleanup', () => {
    it('settles a pending next() promise so awaiters do not hang', async () => {
      // Consumer starts awaiting before any value is enqueued.
      // 値が投入される前にコンシューマーが待機を始める。
      const pending = stream.next();
      // External code cancels the iterator (e.g., timeout race, manual close).
      // 外部のコードがイテレーターを取り消す（例: タイムアウトとの競争、手動クローズ）。
      await stream.return();
      // The original pending promise must resolve cleanly with done:true.
      // 元の保留中 Promise は done:true で正常に解決されなければならない。
      const result = await pending;
      expect(result).toEqual({ done: true, value: undefined });
    });

    // 【補足】コンストラクタに渡したコールバックが return() 時に呼ばれること。
    // 利用側はこれを使って、読み手が中断したことを検知し後片付け（子プロセス停止など）を行える。
    it('return() invokes the optional returned callback', async () => {
      let called = 0;
      const s = new Stream<string>(() => {
        called++;
      });
      await s.return();
      expect(called).toBe(1);
    });
  });

  describe('Iteration Restrictions', () => {
    it('should only allow iteration once', async () => {
      const stream = new Stream<string>();
      stream.enqueue('test');
      stream.done();

      // First iteration should work
      // 1 回目のイテレーションは成功する
      const iterator1 = stream[Symbol.asyncIterator]();
      expect(await iterator1.next()).toEqual({
        value: 'test',
        done: false,
      });

      // Second iteration should throw
      // 2 回目のイテレーションは例外になる（同じストリームを 2 人で読み合うと値が分散してしまうため禁止）
      expect(() => stream[Symbol.asyncIterator]()).toThrow(
        'Stream can only be iterated once',
      );
    });
  });
});
