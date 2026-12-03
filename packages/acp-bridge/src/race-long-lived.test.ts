/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  collectedAfterGc,
  nativeRaceRetainsValues,
} from './internal/testUtils.js';
import { raceLongLived } from './race-long-lived.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/race-long-lived.ts の raceLongLived() の単体テスト。
// raceLongLived は「短命な処理（work）」と「セッション/チャネルと同じ寿命の Promise（longLived）」を
// 競争させるが、素の Promise.race と違って longLived に then リアクションを溜め込まない（メモリリーク防止）。
// 検証の軸は 2 つ:
// 1. 結果の意味が Promise.race と同一であること（勝者の決定順・マイクロタスクのタイミング・reject の伝播）
// 2. 終わった呼び出しの結果値が GC で回収可能になること（internal/testUtils.ts の collectedAfterGc で確認）
// 本番の呼び出し元: channel-transport.ts、channel-liveness.ts、session-control-plane.ts。

// 【補足】外部から resolve/reject できる Promise（いわゆる Deferred）を作るテスト用ヘルパー。
// `let resolve!:` の `!` は確定代入アサーション（Promise の executor が同期的に代入することを保証）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Runs a few calls in a frame of its own, so nothing but the returned
// WeakRef points at the first result once it returns. The first call is the
// one that sets up the long-lived promise's single reaction.
//
// 日本語
// 数回の呼び出しをこの関数専用のスタックフレーム内で実行する。こうすることで、関数が戻った後は
// 返される WeakRef 以外に最初の結果を指すものが無くなる。最初の呼び出しが、長命 Promise に対する
// 唯一のリアクションを登録する呼び出しである。
// 【補足】最初の結果オブジェクトが「唯一のリアクション」に捕捉されていないことを確認したいので、
// 最初の呼び出しの結果を WeakRef（弱参照。Java の java.lang.ref.WeakReference 相当）で追跡する。
// `first ??= ...` は「first が null/undefined のときだけ代入」する論理 null 代入演算子。
async function finishCalls(
  longLived: Promise<never>,
): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const result = { call };
    expect(await raceLongLived(Promise.resolve(result), longLived)).toBe(
      result,
    );
    first ??= new WeakRef(result);
  }
  return first!;
}

// The same for the array form, with a second work that never settles.
// 配列形式版の同じヘルパー。2 つ目の work として、決して決着しない Promise を一緒に渡す。
// 【補足】決着しない work が残っても、勝った方の結果値が保持されないことを確かめるため。
async function finishArrayCalls(
  longLived: Promise<never>,
): Promise<WeakRef<object>> {
  let first: WeakRef<object> | undefined;
  for (let call = 0; call < 3; call++) {
    const result = { call };
    expect(
      await raceLongLived(
        [deferred<object>().promise, Promise.resolve(result)],
        longLived,
      ),
    ).toBe(result);
    first ??= new WeakRef(result);
  }
  return first!;
}

describe('raceLongLived', () => {
  // 【補足】longLived が未決着のまま 3 回呼び出した後、最初の結果が GC で回収されることを検証する
  // （このモジュールの存在理由そのもの）。
  // skip(...) は vitest のテストコンテキスト経由の条件付きスキップ。実行中の Node/V8 で素の
  // Promise.race が値を保持しない（＝そもそもリークが再現しない）場合は、検証に意味が無いので飛ばす。
  it('leaves finished results collectable while the long-lived promise is pending', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const longLived = deferred<never>();
    const finished = await finishCalls(longLived.promise);
    expect(await collectedAfterGc(finished)).toBe(true);
    // Settling it here keeps the long-lived promise reachable through the
    // check above, as a live session's closed signal is.
    // ここで決着させることで、上の検証の間は長命 Promise が到達可能なままに保たれる
    // （生きているセッションの「クローズ」シグナルと同じ状態）。
    // 【補足】ここで参照していないと longLived 自体が先に GC され、リークの有無を正しく検証できない。
    longLived.reject(new Error('closed'));
  });

  // 【補足】it.each によるパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // longLived と work のどちらが先に決着しても、素の Promise.race と全く同じ結果になることを、
  // 同じ入力を両方に与えて結果文字列を比較することで検証する。
  it.each([
    ['the long-lived promise', 'closed first'],
    ['the work', 'work first'],
  ])(
    'lets %s win when it settles first, as Promise.race does',
    async (_winner, order) => {
      const longLived = deferred<never>();
      const work = deferred<string>();
      const closed = new Error('closed');
      const outcomes = [
        Promise.race([work.promise, longLived.promise]),
        raceLongLived(work.promise, longLived.promise),
      ].map((race) =>
        race.then(
          (value) => `resolved ${value}`,
          (error: Error) => `rejected ${error.message}`,
        ),
      );
      if (order === 'closed first') {
        longLived.reject(closed);
        work.resolve('done');
      } else {
        work.resolve('done');
        longLived.reject(closed);
      }
      const [native, patched] = await Promise.all(outcomes);
      expect(patched).toBe(native);
      expect(patched).toBe(
        order === 'closed first' ? 'rejected closed' : 'resolved done',
      );
    },
  );

  // 【補足】配列形式: 複数 work のうち先に決着した fast の値が返ること。
  it('races several works against the long-lived promise', async () => {
    const longLived = deferred<never>();
    const slow = deferred<string>();
    const fast = deferred<string>();
    const raced = raceLongLived(
      [slow.promise, fast.promise],
      longLived.promise,
    );
    fast.resolve('fast');
    await expect(raced).resolves.toBe('fast');
  });

  // 【補足】配列形式でも、終わった呼び出しの結果が GC で回収可能であること。
  it('leaves finished results of several works collectable', async ({
    skip,
  }) => {
    skip(
      !(await nativeRaceRetainsValues()),
      'native Promise.race does not retain finished values on this runtime',
    );
    const longLived = deferred<never>();
    const finished = await finishArrayCalls(longLived.promise);
    expect(await collectedAfterGc(finished)).toBe(true);
    longLived.reject(new Error('closed'));
  });

  // 【補足】マイクロタスクのタイミングが Promise.race と一致すること（余計な hop＝追加の
  // マイクロタスク待ちが無いこと）を検証する。既に resolve 済みの 'ack' のリアクションが走る前に
  // longLived を reject しても、Promise.race 同様に 'ack' が勝つ必要がある。
  it('races several works with no extra hop, as Promise.race does', async () => {
    const longLived = deferred<never>();
    const works = [deferred<string>().promise, Promise.resolve('ack')];
    const outcomes = [
      Promise.race([...works, longLived.promise]),
      raceLongLived(works, longLived.promise),
    ].map((race) =>
      race.then(
        (value) => `resolved ${value}`,
        (error: Error) => `rejected ${error.message}`,
      ),
    );
    // Settles after both calls but before the settled work's reaction runs.
    // 両方の呼び出しの後、ただし決着済み work のリアクションが走る前に決着させる。
    longLived.reject(new Error('closed'));
    const [native, patched] = await Promise.all(outcomes);
    expect(patched).toBe(native);
    expect(patched).toBe('resolved ack');
  });

  // 【補足】work 側の reject が、同じ Error インスタンスのまま呼び出し元に伝わること。
  it('passes through a failure of the work', async () => {
    const longLived = deferred<never>();
    const failure = new Error('call failed');
    await expect(
      raceLongLived(Promise.reject(failure), longLived.promise),
    ).rejects.toBe(failure);
  });

  // 【補足】同じ longLived を待つ複数の呼び出しが、longLived の reject（例: チャネル切断）で
  // すべて同じエラーで失敗すること。内部では 1 つのリアクションが全 waiter に通知する。
  it('rejects every waiting call when the long-lived promise rejects', async () => {
    const longLived = deferred<never>();
    const first = raceLongLived(deferred<string>().promise, longLived.promise);
    const second = raceLongLived(deferred<string>().promise, longLived.promise);
    const closed = new Error('channel closed');
    longLived.reject(closed);
    await expect(first).rejects.toBe(closed);
    await expect(second).rejects.toBe(closed);
  });

  // 【補足】longLived が既に reject 済みの後に始まった呼び出しも即座に同じエラーで失敗すること
  // （実装では state.settled の場合に素の Promise.race へフォールバックする経路）。
  it('rejects calls that start after the long-lived promise rejected', async () => {
    const longLived = deferred<never>();
    const closed = new Error('channel closed');
    longLived.reject(closed);
    await expect(
      raceLongLived(deferred<string>().promise, longLived.promise),
    ).rejects.toBe(closed);
    await expect(
      raceLongLived(deferred<string>().promise, longLived.promise),
    ).rejects.toBe(closed);
  });

  // 【補足】longLived が reject ではなく resolve した場合（例: 停止を値で通知する { kind: 'stopped' }）、
  // 待機中の呼び出しはその値で resolve されること。
  it('resolves waiting calls with the value of a long-lived promise that fulfills', async () => {
    const longLived = deferred<{ kind: 'stopped' }>();
    const waiting = raceLongLived(
      deferred<string>().promise,
      longLived.promise,
    );
    longLived.resolve({ kind: 'stopped' });
    await expect(waiting).resolves.toEqual({ kind: 'stopped' });
  });
});
