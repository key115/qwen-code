/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import {
  _resetCleanupFunctionsForTest,
  registerCleanup,
  runExitCleanup,
} from './cleanup';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】このファイルの役割: cleanup.ts（プロセス終了時の後片付け関数を登録・実行する仕組み）の単体テスト。
// registerCleanup() は llm.tsx、ui/AppContainer.tsx、ui/startInteractiveUI.tsx などから呼ばれ、
// 会話記録の flush、MCP 切断、テレメトリ送信などを登録する。runExitCleanup() は終了直前に 1 回それらを順に実行する。
// 検証している観点:
//   - 同期/非同期関数の実行、`first: true` による優先実行、登録解除（unregister）の各種タイミング
//   - 同時に呼ばれた runExitCleanup() は同じ Promise を共有する（二重実行しない）
//   - 1 つが例外・拒否・ハングしても残りを実行し、全体として時間内に必ず終わる（終了が永久に止まらない）
// 【補足】describe / it / expect / beforeEach を import せずに使っているのは、vitest の globals 設定で
// グローバルに提供されているため（vi だけは明示的に import している）。

describe('cleanup', () => {
  beforeEach(() => {
    // The previous `global['cleanupFunctions'] = []` setup was dead code —
    // the array is module-private, not on `global`. Tests passed by accident
    // because `runExitCleanup` itself clears at the end. A test that throws
    // before reaching `runExitCleanup` would leak state into the next case.
    //
    // 日本語
    // 従来の `global['cleanupFunctions'] = []` は効果がなかった。
    // 配列はモジュール内にあり、`global` にはない。
    // テストが通ったのは、`runExitCleanup` 自体が最後に配列を空にするため。
    // `runExitCleanup` の前に例外を投げるテストでは、状態が次のケースへ持ち越される。
    _resetCleanupFunctionsForTest();
  });

  it('should run a registered synchronous function', async () => {
    const cleanupFn = vi.fn();
    registerCleanup(cleanupFn);

    await runExitCleanup();

    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('should run a registered asynchronous function', async () => {
    const cleanupFn = vi.fn().mockResolvedValue(undefined);
    registerCleanup(cleanupFn);

    await runExitCleanup();

    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('should run multiple registered functions', async () => {
    const syncFn = vi.fn();
    const asyncFn = vi.fn().mockResolvedValue(undefined);

    registerCleanup(syncFn);
    registerCleanup(asyncFn);

    await runExitCleanup();

    expect(syncFn).toHaveBeenCalledTimes(1);
    expect(asyncFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】`{ first: true }` で登録したものは、先に登録された通常の後片付けより前に実行される
  // （配列の先頭に入れる）。例: コンテナなどの外部リソースを他の処理より先に確実に止めたい場合に使う。
  it('runs priority resource cleanup before earlier ordinary registrations', async () => {
    const order: string[] = [];
    registerCleanup(() => {
      order.push('ordinary');
    });
    registerCleanup(
      () => {
        order.push('container');
      },
      { first: true },
    );
    await runExitCleanup();
    expect(order).toEqual(['container', 'ordinary']);
  });

  // 【補足】1 回目の実行が終わる前に 2 回目が呼ばれても、同じ Promise を返し後片付けは 1 回だけ走ることを確認する。
  // 例: Ctrl+C のシグナル処理と通常終了が同時に終了処理を呼ぶ場合に、flush などを二重に実行しないため。
  // 後片付け関数は resolve を外に取り出した「終わらない Promise」にして、実行中の状態を意図的に作っている。
  it('shares an in-flight cleanup pass between concurrent callers', async () => {
    let finishCleanup: (() => void) | undefined;
    const cleanupFn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve;
        }),
    );
    registerCleanup(cleanupFn);

    const first = runExitCleanup();
    await vi.waitFor(() => expect(cleanupFn).toHaveBeenCalledOnce());
    const second = runExitCleanup();

    expect(second).toBe(first);
    finishCleanup?.();
    await Promise.all([first, second]);
    expect(cleanupFn).toHaveBeenCalledOnce();
  });

  // 【補足】registerCleanup() の戻り値は登録解除関数。2 回呼んでも安全（冪等）であることも確認する。
  it('should let a caller unregister a cleanup', async () => {
    const cleanupFn = vi.fn();
    const unregister = registerCleanup(cleanupFn);

    unregister();
    unregister();
    await runExitCleanup();

    expect(cleanupFn).not.toHaveBeenCalled();
  });

  // 【補足】ここから 4 件は「実行中に登録/解除が起きる」ケース。本体は実行前に項目を配列から取り出すので、
  // 自分自身を解除しても後続の項目の位置がずれて飛ばされることはない。優先登録（first）の有無の両方で確認する。
  it.each([false, true])(
    'keeps later cleanups when the current cleanup unregisters itself (priority: %s)',
    async (first) => {
      const order: string[] = [];
      const unregister = registerCleanup(
        () => {
          order.push('first');
          unregister();
        },
        { first },
      );
      registerCleanup(() => {
        order.push('second');
      });
      registerCleanup(() => {
        order.push('third');
      });

      await runExitCleanup();

      expect(order).toEqual(['first', 'second', 'third']);
    },
  );

  // 【補足】実行中（await 中）の項目を外部から解除しても、まだ実行していない後続項目は残って実行される。
  it('keeps pending cleanups when an awaited cleanup is unregistered', async () => {
    const order: string[] = [];
    let finishCleanup!: () => void;
    const started = vi.fn();
    const unregister = registerCleanup(async () => {
      order.push('first');
      started();
      await new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
    });
    registerCleanup(() => {
      order.push('second');
    });

    const cleanup = runExitCleanup();
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    unregister();
    finishCleanup();
    await cleanup;

    expect(order).toEqual(['first', 'second']);
  });

  // 【補足】逆に、実行中の後片付けが「まだ実行されていない別の項目」を解除した場合は、その項目は実行されない。
  it('still allows a cleanup to unregister pending work', async () => {
    const pending = vi.fn();
    registerCleanup(() => unregister());
    const unregister = registerCleanup(pending);
    const following = vi.fn();
    registerCleanup(following);

    await runExitCleanup();

    expect(pending).not.toHaveBeenCalled();
    expect(following).toHaveBeenCalledOnce();
  });

  // 【補足】後片付けの最中に新しく登録された項目も同じ実行で処理される。優先登録は「次」に、通常登録は末尾に入る。
  // 現在実行中の項目は既に取り出されているので、二度実行されない。
  it('runs newly registered priority work next without repeating the current cleanup', async () => {
    const order: string[] = [];
    let registered = false;
    registerCleanup(() => {
      order.push('first');
      if (registered) return;
      registered = true;
      registerCleanup(
        () => {
          order.push('priority');
        },
        { first: true },
      );
      registerCleanup(() => {
        order.push('appended');
      });
    });
    registerCleanup(() => {
      order.push('second');
    });

    await runExitCleanup();

    expect(order).toEqual(['first', 'priority', 'second', 'appended']);
  });

  // 【補足】同じ関数を 2 回登録した場合、解除関数は「自分の登録 1 件」だけを消す（関数の同一性ではなく
  // 登録ごとのエントリーオブジェクトで識別する）ので、もう 1 件は実行される。
  it('does not unregister another registration of the same callback', async () => {
    const cleanupFn = vi.fn(() => unregister());
    const unregister = registerCleanup(cleanupFn);
    registerCleanup(cleanupFn);

    await runExitCleanup();

    expect(cleanupFn).toHaveBeenCalledTimes(2);
  });

  it('should continue running cleanup functions even if one throws an error', async () => {
    const errorFn = vi.fn(() => {
      throw new Error('Test Error');
    });
    const successFn = vi.fn();

    registerCleanup(errorFn);
    registerCleanup(successFn);

    await runExitCleanup();

    expect(errorFn).toHaveBeenCalledTimes(1);
    expect(successFn).toHaveBeenCalledTimes(1);
  });

  describe('timeout failsafes', () => {
    // Without these the async-jsonl flush() could hang exit forever on slow
    // disks / dead sockets — sync writes were inherently bounded, async aren't.
    //
    // 日本語
    // この制限がないと、ディスクが遅い場合やソケットが切れている場合に async-jsonl の flush() が
    // 終了を永久に妨げ得る。同期書き込みには処理の区切りがあったが、非同期書き込みにはない。

    // 【補足】永遠に解決しない Promise を返す後片付けがあっても、関数ごとのタイムアウト（ここでは 50ms）で打ち切り、
    // 次の項目を実行する。expectWithinLatencyBudget() は CI の負荷を考慮した時間上限の検証ヘルパー。
    it('caps a hung cleanup at the per-fn timeout and proceeds to the next one', async () => {
      const hangFn = vi.fn(() => new Promise<void>(() => {}));
      const nextFn = vi.fn();

      registerCleanup(hangFn);
      registerCleanup(nextFn);

      const start = Date.now();
      await runExitCleanup({
        _testPerFnTimeoutMs: 50,
        _testOverallTimeoutMs: 5_000,
      });
      const elapsed = Date.now() - start;

      expect(hangFn).toHaveBeenCalledTimes(1);
      expect(nextFn).toHaveBeenCalledTimes(1);
      expectWithinLatencyBudget(elapsed, 500);
    });

    it('caps overall wall-clock time when many cleanups all hang', async () => {
      // 100 × 50ms perFn ≈ 5000ms drain — structurally impossible for "drain
      // finished naturally" to satisfy < 800ms, so the upper bound proves
      // wallClock actually fired. Lower bound proves we waited for it and
      // didn't short-circuit. 800ms slack absorbs CI scheduler jitter. On
      // the pool the bound keeps asserting with x5 slack: 4000ms still sits
      // under the ~5000ms no-cap drain but above a ~100ms firing under the
      // fleet's ~5x contention (a larger multiple would clear the drain).
      //
      // 日本語
      // 各処理に 50 ms ずつ、100 件で約 5000 ms かかる。
      // 自然に処理を終えて 800 ms 未満に収まることはないので、上限で
      // wallClock が実際に発火したと確認できる。下限では、その発火を待ったことと
      // 待機を省略していないことを確認する。800 ms の余裕で CI のスケジューリングの揺れを吸収する。
      // 共有環境ではこれを 5 倍にしても検証できる。4000 ms は
      // 制限なしの約 5000 ms より短く、混雑が約 5 倍の環境でも約 100 ms で発火する処理より長い。
      // これ以上倍率を上げると、制限なしの処理も上限内に収まってしまう。
      for (let i = 0; i < 100; i++) {
        registerCleanup(() => new Promise<void>(() => {}));
      }

      const start = Date.now();
      await runExitCleanup({
        _testPerFnTimeoutMs: 50,
        _testOverallTimeoutMs: 100,
      });
      const elapsed = Date.now() - start;

      expectWithinLatencyBudget(elapsed, 800, { poolMultiplier: 5 });
      expect(elapsed).toBeGreaterThanOrEqual(80);
    });

    it('still calls fast cleanups normally when timeouts are configured', async () => {
      const fastFn = vi.fn().mockResolvedValue(undefined);
      registerCleanup(fastFn);

      await runExitCleanup({
        _testPerFnTimeoutMs: 1_000,
        _testOverallTimeoutMs: 2_000,
      });

      expect(fastFn).toHaveBeenCalledTimes(1);
    });

    it('does not let a rejected cleanup poison the chain', async () => {
      // The original `for…await` already swallowed sync throws; this guards
      // the new withTimeout wrapper against rejected-async-cleanup leaks.
      //
      // 日本語
      // 元の `for…await` は同期例外をすでに握りつぶしていた。
      // 新しい withTimeout のラッパーでも、非同期の後片付けの拒否が外へ漏れないようにする。
      const rejectFn = vi.fn().mockRejectedValue(new Error('boom'));
      const nextFn = vi.fn();

      registerCleanup(rejectFn);
      registerCleanup(nextFn);

      await expect(
        runExitCleanup({
          _testPerFnTimeoutMs: 50,
          _testOverallTimeoutMs: 1_000,
        }),
      ).resolves.toBeUndefined();
      expect(rejectFn).toHaveBeenCalledTimes(1);
      expect(nextFn).toHaveBeenCalledTimes(1);
    });

    // 【補足】全体タイムアウトで打ち切られた実行（1 回目）は、後から登録された項目を処理してはいけない。
    // 手順:
    //   1. 偽タイマー（vi.useFakeTimers）で全体タイムアウト 10ms を進め、1 回目を打ち切らせる
    //   2. その後に 2 件登録し、1 回目でハングしていた項目を解決させる
    //   3. 打ち切られた 1 回目のループが再開して新規登録分を実行しない（draining=false で止まる）ことを確認
    //   4. 改めて runExitCleanup() を呼ぶと、その 2 件が実行される
    it('does not drain registrations from a later pass after the overall timeout', async () => {
      vi.useFakeTimers();
      try {
        let finishCleanup!: () => void;
        registerCleanup(
          () =>
            new Promise<void>((resolve) => {
              finishCleanup = resolve;
            }),
        );
        const cleanup = runExitCleanup({
          _testPerFnTimeoutMs: 1_000,
          _testOverallTimeoutMs: 10,
        });
        await vi.advanceTimersByTimeAsync(10);
        await cleanup;

        const nextFn = vi.fn();
        const lastFn = vi.fn();
        registerCleanup(nextFn);
        registerCleanup(lastFn);
        finishCleanup();
        await vi.advanceTimersByTimeAsync(0);
        expect(nextFn).not.toHaveBeenCalled();
        expect(lastFn).not.toHaveBeenCalled();

        await runExitCleanup();
        expect(nextFn).toHaveBeenCalledOnce();
        expect(lastFn).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
