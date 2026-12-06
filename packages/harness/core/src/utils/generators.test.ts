/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { all, lastX, returnValue, toArray, fromArray } from './generators.js';

// 【補足】このファイルの役割: generators.ts（非同期ジェネレーター AsyncGenerator 用のユーティリティ）の単体テスト。
// 非同期ジェネレーター（`async function*`）は、値を 1 つずつ非同期に yield する関数で、
// `for await (const v of gen)` で消費する。Java の Iterator が非同期になったもの、あるいは
// 簡易な Reactive Stream とイメージすると近い。LLM のストリーミング応答やツール実行の進捗通知など、
// エージェント内部で「順次届く値」を扱う場面で多用される。
// テスト対象:
//   - lastX: 最後に yield された値を返す / returnValue: return された値を返す
//   - toArray / fromArray: 配列との相互変換
//   - all(gens, cap?): 複数のジェネレーターを同時実行数 cap 以内で並行に回し、値を届いた順に流す（マージ）

/** Helper: create an async generator that yields the given values with optional delays. （ヘルパー: 指定した値を、必要なら遅延を挟みながら順に yield する非同期ジェネレーターを作る） */
async function* yieldValues<T>(
  values: T[],
  delayMs = 0,
): AsyncGenerator<T, void> {
  for (const v of values) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    yield v;
  }
}

/** Helper: create a generator that records when it's iterated (for concurrency verification). （ヘルパー: いつ反復されたかを log に記録するジェネレーターを作る。並行実行数の検証用） */
// 【補足】log には 'start:ID'（最初の next() で本体が動き出した）、'yield:ID:値'、'end:ID' が記録される。
// ジェネレーターは next() が呼ばれるまで本体が実行されない（遅延評価）ので、'start' の順番で
// all() がいつそのジェネレーターを回し始めたかが分かる。
function trackedGenerator(
  id: string,
  values: number[],
  log: string[],
  delayMs = 0,
): AsyncGenerator<number, void> {
  return (async function* () {
    log.push(`start:${id}`);
    for (const v of values) {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      yield v;
      log.push(`yield:${id}:${v}`);
    }
    log.push(`end:${id}`);
  })();
}

describe('lastX', () => {
  it('returns the last yielded value', async () => {
    const result = await lastX(yieldValues([1, 2, 3]));
    expect(result).toBe(3);
  });

  it('returns single value for single-element generator', async () => {
    const result = await lastX(yieldValues(['only']));
    expect(result).toBe('only');
  });

  it('throws on empty generator', async () => {
    await expect(lastX(yieldValues([]))).rejects.toThrow(
      'No items in generator',
    );
  });
});

describe('returnValue', () => {
  it('returns the generator return value', async () => {
    async function* gen(): AsyncGenerator<string, number> {
      yield 'a';
      yield 'b';
      return 42;
    }
    const result = await returnValue(gen());
    expect(result).toBe(42);
  });

  it('works with generator that returns immediately', async () => {
    async function* gen(): AsyncGenerator<never, string> {
      // This generator returns immediately without yielding
      // The return value is what returnValue() extracts
      //
      // 日本語
      // このジェネレーターは何も yield せずにすぐ return する。
      // returnValue() が取り出すのはこの return の値。
      // 【補足】`yield* [] as never[]` は空配列への委譲で実質何もしない。ジェネレーター関数には
      // yield 式が必要という lint ルールを満たすための書き方と思われる【推測】。
      yield* [] as never[];
      return 'immediate';
    }
    const result = await returnValue(gen());
    expect(result).toBe('immediate');
  });
});

describe('toArray', () => {
  it('collects all values into an array', async () => {
    const result = await toArray(yieldValues([1, 2, 3]));
    expect(result).toEqual([1, 2, 3]);
  });

  it('returns empty array for empty generator', async () => {
    const result = await toArray(yieldValues([]));
    expect(result).toEqual([]);
  });
});

describe('fromArray', () => {
  it('yields each array element', async () => {
    const result = await toArray(fromArray([10, 20, 30]));
    expect(result).toEqual([10, 20, 30]);
  });

  it('yields nothing for empty array', async () => {
    const result = await toArray(fromArray([]));
    expect(result).toEqual([]);
  });
});

// 【補足】all() は並行実行なので値の到着順は保証されない。そのため多くのテストで result.sort() してから比較する。
describe('all', () => {
  it('yields all values from multiple generators', async () => {
    const gens = [yieldValues([1, 2]), yieldValues([3, 4]), yieldValues([5])];

    const result = await toArray(all(gens));
    expect(result.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('handles empty generator list', async () => {
    const result = await toArray(all([]));
    expect(result).toEqual([]);
  });

  it('handles single generator', async () => {
    const result = await toArray(all([yieldValues([1, 2, 3])]));
    expect(result).toEqual([1, 2, 3]);
  });

  it('handles generators that yield nothing', async () => {
    const gens = [yieldValues<number>([]), yieldValues([1]), yieldValues([])];
    const result = await toArray(all(gens));
    expect(result).toEqual([1]);
  });

  it('respects concurrency cap', async () => {
    const log: string[] = [];
    const gens = [
      trackedGenerator('A', [1], log, 5),
      trackedGenerator('B', [2], log, 5),
      trackedGenerator('C', [3], log, 5),
      trackedGenerator('D', [4], log, 5),
    ];

    await toArray(all(gens, 2));

    // With cap=2, only 2 generators should start initially.
    // A and B start first; C and D start after A or B finish.
    //
    // 日本語
    // cap=2 なので、最初に開始されるのは 2 つだけのはず。
    // まず A と B が開始し、C と D は A か B が終わってから開始する。
    const starts = log.filter((l) => l.startsWith('start:'));
    expect(starts).toHaveLength(4);

    // First two starts should be A and B (order preserved)
    // 最初の 2 つの開始は A と B のはず（順序は保たれる）
    expect(starts[0]).toBe('start:A');
    expect(starts[1]).toBe('start:B');
  });

  it('cap=1 produces serial execution', async () => {
    const log: string[] = [];
    const gens = [
      trackedGenerator('A', [1, 2], log),
      trackedGenerator('B', [3, 4], log),
    ];

    const result = await toArray(all(gens, 1));

    // With cap=1, A should fully complete before B starts
    // cap=1 なら、A が完全に終わってから B が始まるはず（直列実行）
    const aEnd = log.indexOf('end:A');
    const bStart = log.indexOf('start:B');
    expect(aEnd).toBeLessThan(bStart);

    // All values collected
    // すべての値が集められている（直列なので並びも元の順のまま）
    expect(result).toEqual([1, 2, 3, 4]);
  });

  it('cap=Infinity starts all generators immediately', async () => {
    const log: string[] = [];
    const gens = [
      trackedGenerator('A', [1], log),
      trackedGenerator('B', [2], log),
      trackedGenerator('C', [3], log),
    ];

    await toArray(all(gens, Infinity));

    // All three should start before any yields
    // どれかが yield するより前に、3 つすべてが開始しているはず
    const starts = log.filter((l) => l.startsWith('start:'));
    expect(starts).toHaveLength(3);
    // The first three log entries should all be starts
    // ログの先頭 3 件はすべて start のはず
    expect(log[0]).toBe('start:A');
    expect(log[1]).toBe('start:B');
    expect(log[2]).toBe('start:C');
  });

  it('default concurrency is Infinity (all start immediately)', async () => {
    const log: string[] = [];
    const gens = [
      trackedGenerator('A', [1], log),
      trackedGenerator('B', [2], log),
    ];

    await toArray(all(gens)); // no cap argument （cap 引数を省略）

    expect(log[0]).toBe('start:A');
    expect(log[1]).toBe('start:B');
  });

  it('sliding window: finished generator slot is reused', async () => {
    const log: string[] = [];
    // A finishes after one value, freeing a slot for C while B is still producing
    // A は値を 1 つ出して終わり、B がまだ値を生成している間に C 用の枠（slot）が空く
    // 【補足】スライディングウィンドウ（sliding window）方式: 「全部終わるまで次の組を待つ」バッチ方式ではなく、
    // 1 つ終わるたびに空いた枠へ次を投入する。遅いジェネレーターが他を足止めしないための設計。
    const gens = [
      trackedGenerator('A', [1], log), // finishes quickly （すぐ終わる）
      trackedGenerator('B', [2, 3, 4], log, 5), // slow, multiple values （遅く、複数の値を出す）
      trackedGenerator('C', [5], log), // waiting （待機している）
    ];

    const result = await toArray(all(gens, 2));

    // A and B start first (cap=2)
    // 最初に A と B が開始する（cap=2）
    expect(log[0]).toBe('start:A');
    expect(log[1]).toBe('start:B');

    // C should start after A ends (takes its slot), and before B ends
    // C は A の終了後（A の枠を引き継いで）、かつ B の終了前に開始するはず
    const cStart = log.indexOf('start:C');
    const aEnd = log.indexOf('end:A');
    const bEnd = log.indexOf('end:B');
    expect(cStart).toBeGreaterThan(aEnd);
    expect(cStart).toBeLessThan(bEnd);

    // All values collected
    // すべての値が集められている
    expect(result.sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
