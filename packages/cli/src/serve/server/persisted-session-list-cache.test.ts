/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PersistedSessionListCache,
  type PersistedSessionListScope,
  type PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';

// 【補足】このファイルの役割: ./persisted-session-list-cache.ts の PersistedSessionListCache
// （ディスク上のセッション一覧スキャン結果を短い TTL でメモリキャッシュするクラス）の単体テスト。
// 本番では packages/cli/src/serve/server/session-list.ts が TTL 2 秒で生成し、lookup()/invalidate() を呼ぶ。
// 検証の観点:
//   - シングルフライト（同じスコープの同時要求でスキャンを 1 回にまとめる）と status（scan/cache_hit/single_flight）
//   - 待機者ごとの中断（AbortSignal）と、待機者が 0 になったときの共有スキャンの中止・切り離し
//   - invalidate() の世代管理（古いスキャンの結果・失敗が新しいスキャンやキャッシュを壊さない）
//   - 完了時刻起点の非スライド TTL、スコープの分離、保持件数上限による追い出し、タイマーの unref
// コンストラクタ引数は (ttlMs, maxRetainedSummaries)。多くのテストは TTL 2 秒・上限 50,000 件。
//
// 【補足】テスト共通のスコープ（ランタイムのベースディレクトリ × ワークスペース × アーカイブ状態）。
const SCOPE: PersistedSessionListScope = {
  runtimeBaseDir: '/runtime/one',
  workspaceCwd: '/workspace/one',
  archiveState: 'active',
};

// 【補足】count 件のダミーセッション要約を持つスキャン結果を作る。件数は保持上限のテストで使う。
function snapshot(count = 1): PersistedSessionListSnapshot {
  return {
    sessions: Array.from({ length: count }, (_, index) => ({
      sessionId: `session-${index}`,
      workspaceCwd: SCOPE.workspaceCwd,
      createdAt: '2026-08-10T00:00:00.000Z',
      clientCount: 0,
      hasActivePrompt: false,
    })),
    truncated: false,
    scanPages: 1,
    scanDurationMs: 10,
  };
}

// 【補足】外から resolve/reject できる Promise を作るヘルパー（いわゆる Deferred）。
// loader の完了タイミングをテスト側で自由に制御し、「スキャン実行中」の状態を作るために使う。
// `let resolve!:` の `!` は確定代入アサーション（definite assignment assertion）で、
// Promise のコンストラクタ内で必ず代入されることをコンパイラに伝える。
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】偽タイマー（fake timers）と Date.now のスパイを各テスト後に元へ戻す。
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PersistedSessionListCache', () => {
  // 【補足】同じスコープへ 5 回同時に lookup すると、最初だけ 'scan'、残り 4 回は 'single_flight' になり、
  // loader は 1 回しか呼ばれないこと。各呼び出しの promise は別オブジェクト（待機者ごとに中断できるよう
  // 個別の Promise を返す）であること。loader の呼び出しはマイクロタスクで遅延されるため、
  // lookup 直後の時点ではまだ呼ばれていないことも確認している。
  it('single-flights concurrent loads for the same scope', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    const loader = vi.fn(() => load.promise);
    const lookups = Array.from({ length: 5 }, () =>
      cache.lookup(SCOPE, loader),
    );

    expect(lookups.map((lookup) => lookup.status)).toEqual([
      'scan',
      'single_flight',
      'single_flight',
      'single_flight',
      'single_flight',
    ]);
    for (const lookup of lookups.slice(1)) {
      expect(lookup.promise).not.toBe(lookups[0]!.promise);
    }
    expect(loader).not.toHaveBeenCalled();
    load.resolve(snapshot());
    await expect(
      Promise.all(lookups.map((lookup) => lookup.promise)),
    ).resolves.toHaveLength(5);
    expect(loader).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  // 【補足】待機者が 2 人いるとき、片方（leader）が切断しても leader の promise だけが reject され、
  // 共有スキャンの signal は中断されない。残った follower は結果を受け取り、結果はキャッシュされる。
  // `await Promise.resolve()` は 1 マイクロタスク進めて loader を実際に開始させるための待ち。
  it('cancels one waiter without aborting the shared load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    let loadSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loadSignal = signal;
      return load.promise;
    });
    const leaderController = new AbortController();
    const reason = new Error('leader disconnected');
    const leader = cache.lookup(SCOPE, loader, {
      signal: leaderController.signal,
    });
    const follower = cache.lookup(SCOPE, loader);

    await Promise.resolve();
    leaderController.abort(reason);
    await expect(leader.promise).rejects.toBe(reason);
    expect(loadSignal?.aborted).toBe(false);

    load.resolve(snapshot());
    await expect(follower.promise).resolves.toEqual(snapshot());
    expect(cache.lookup(SCOPE, loader).status).toBe('cache_hit');
    cache.clear();
  });

  // 【補足】abort(null) のように中断理由が null でも、既定の AbortError に置き換えず null のまま reject すること。
  it('preserves a null caller abort reason', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const lookup = cache.lookup(SCOPE, async () => snapshot(), {
      signal: controller.signal,
    });

    controller.abort(null);

    await expect(lookup.promise).rejects.toBeNull();
    cache.clear();
  });

  // 【補足】スキャン完了の処理中（sessions プロパティを読んだ瞬間）に呼び出し元が中断するという
  // 競合状態を、getter を仕込んで再現する。完了が先に確定していれば、後から来た中断より結果が優先される。
  it('keeps the load result when it settles before caller cancellation', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const load = deferred<PersistedSessionListSnapshot>();
    const controller = new AbortController();
    const reason = new Error('late caller cancellation');
    const completed = snapshot();
    const sessions = completed.sessions;
    Object.defineProperty(completed, 'sessions', {
      get() {
        controller.abort(reason);
        return sessions;
      },
    });
    const lookup = cache.lookup(SCOPE, () => load.promise, {
      signal: controller.signal,
    });

    load.resolve(completed);

    await expect(lookup.promise).resolves.toBe(completed);
    expect(controller.signal.aborted).toBe(true);
    cache.clear();
  });

  // 【補足】loader はマイクロタスクで遅延起動されるので、その前に唯一の待機者が中断すれば loader は
  // 一度も呼ばれない（無駄なディスクスキャンをしない）。その後の lookup は改めて 'scan' になる。
  it('does not start a load when its only waiter cancels before the loader microtask', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const reason = new Error('cancel before start');
    const loader = vi.fn(async () => snapshot());
    const lookup = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });

    controller.abort(reason);
    await expect(lookup.promise).rejects.toBe(reason);
    await Promise.resolve();
    expect(loader).not.toHaveBeenCalled();

    const retry = cache.lookup(SCOPE, loader);
    expect(retry.status).toBe('scan');
    await retry.promise;
    cache.clear();
  });

  // 【補足】最後の待機者が中断すると共有スキャンの signal も中断され、スロットから切り離される。
  // 直後の lookup は中断済みスキャンに相乗りせず新しい 'scan' を始める。古いスキャンが遅れて成功しても
  // キャッシュに入らず（中断済みのため）、新しいスキャンの完了後に初めて 'cache_hit' になる。
  it('detaches an aborted load so a new scan can start immediately', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    let oldLoadSignal: AbortSignal | undefined;
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce((signal) => {
        oldLoadSignal = signal;
        return oldLoad.promise;
      })
      .mockImplementationOnce(() => newLoad.promise);
    const controller = new AbortController();
    const reason = new Error('last waiter disconnected');
    const oldLookup = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });
    await Promise.resolve();

    controller.abort(reason);
    await expect(oldLookup.promise).rejects.toBe(reason);
    expect(oldLoadSignal?.aborted).toBe(true);
    const newLookup = cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(2);

    oldLoad.resolve(snapshot(1));
    await Promise.resolve();
    expect(cache.lookup(SCOPE, loader).status).toBe('single_flight');
    newLoad.resolve(snapshot(2));
    await newLookup.promise;
    expect(cache.lookup(SCOPE, loader).status).toBe('cache_hit');
    cache.clear();
  });

  // 【補足】切り離された古いスキャンが後から失敗しても、その失敗処理が置き換え後の新しいスキャン
  // （inFlight）を消さないこと（「自分がまだ inFlight か」を確認してから外す実装の検証）。
  it('does not let a detached load rejection clear its replacement', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce(() => oldLoad.promise)
      .mockImplementationOnce(() => newLoad.promise);
    const controller = new AbortController();
    const reason = new Error('old waiter gone');
    const oldLookup = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });
    await Promise.resolve();

    controller.abort(reason);
    await expect(oldLookup.promise).rejects.toBe(reason);
    const newLookup = cache.lookup(SCOPE, loader);
    await Promise.resolve();
    oldLoad.reject(new Error('late old failure'));
    await Promise.resolve();
    expect(cache.lookup(SCOPE, loader).status).toBe('single_flight');

    newLoad.resolve(snapshot());
    await newLookup.promise;
    cache.clear();
  });

  // 【補足】既に中断済みの signal で lookup すると、Promise ではなく同期的に例外を投げ、
  // スロットも loader 呼び出しも作らない。後続の通常 lookup は普通に 'scan' になる。
  it('rejects an already-aborted caller without creating a slot or load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const controller = new AbortController();
    const reason = new Error('already gone');
    controller.abort(reason);
    const loader = vi.fn(async () => snapshot());

    expect(() =>
      cache.lookup(SCOPE, loader, { signal: controller.signal }),
    ).toThrow(reason);
    expect(loader).not.toHaveBeenCalled();
    const lookup = cache.lookup(SCOPE, loader);
    expect(lookup.status).toBe('scan');
    await lookup.promise;
    cache.clear();
  });

  // 【補足】キャッシュ命中でも値は非同期で渡されるため、その間に中断されれば reject される。loader は再実行されない。
  it('honors cancellation before delivering a cache hit', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    await cache.lookup(SCOPE, loader).promise;
    const controller = new AbortController();
    const reason = new Error('cache-hit caller disconnected');
    const lookup = cache.lookup(SCOPE, loader, {
      signal: controller.signal,
    });

    controller.abort(reason);
    await expect(lookup.promise).rejects.toBe(reason);
    expect(loader).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  // 【補足】失敗はキャッシュしない。相乗りした待機者も同じエラーで reject され、次の lookup は再スキャンになる。
  it('does not retain loader failures', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const error = new Error('scan failed');
    const loader = vi
      .fn<() => Promise<PersistedSessionListSnapshot>>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(snapshot());
    const first = cache.lookup(SCOPE, loader);
    const joined = cache.lookup(SCOPE, loader);

    const results = await Promise.allSettled([first.promise, joined.promise]);
    expect(results).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
    const retry = cache.lookup(SCOPE, loader);
    expect(retry.status).toBe('scan');
    await retry.promise;
    expect(loader).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  // 【補足】TTL はスキャン完了時刻から測り、命中しても延長されない（非スライド）。
  // 1000ms 後は命中（cacheAgeMs=1000）、さらに 1001ms 後（計 2001ms）は期限切れで再スキャン。
  it('uses a non-sliding TTL measured from load completion', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    await cache.lookup(SCOPE, loader).promise;

    await vi.advanceTimersByTimeAsync(1_000);
    expect(cache.lookup(SCOPE, loader)).toMatchObject({
      status: 'cache_hit',
      cacheAgeMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_001);
    expect(cache.lookup(SCOPE, loader).status).toBe('scan');
    cache.clear();
  });

  // 【補足】期限切れタイマーがまだ発火していなくても、読み取り時に Date.now() で経過時間を計算し、
  // TTL（2000ms）に達していれば使わない。タイマー頼みにしない二重の期限判定を検証する。
  it('rejects an installed value when its read-path age reaches the TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new PersistedSessionListCache(2_000, 50_000);
    await cache.lookup(SCOPE, async () => snapshot()).promise;

    now.mockReturnValue(3_000);
    const reload = deferred<PersistedSessionListSnapshot>();
    const lookup = cache.lookup(SCOPE, () => reload.promise);
    expect(lookup.status).toBe('scan');

    reload.resolve(snapshot());
    await lookup.promise;
    cache.clear();
  });

  // 【補足】スコープの 3 要素のどれか 1 つでも違えば別キャッシュとなり、それぞれ loader が呼ばれる（計 4 回）。
  it('isolates archive state, runtime root, and workspace', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const loader = vi.fn(async () => snapshot());
    const scopes: PersistedSessionListScope[] = [
      SCOPE,
      { ...SCOPE, archiveState: 'archived' },
      { ...SCOPE, runtimeBaseDir: '/runtime/two' },
      { ...SCOPE, workspaceCwd: '/workspace/two' },
    ];

    await Promise.all(
      scopes.map((scope) => cache.lookup(scope, loader).promise),
    );
    expect(loader).toHaveBeenCalledTimes(4);
    cache.clear();
  });

  // 【補足】スキャン中に invalidate() すると世代番号が進む。実行中の古いスキャンは中断されず
  // （既存の待機者には結果を返す）、しかし結果はキャッシュに保存されず、新しいスキャン（inFlight）も
  // 消さない。新しいスキャンの完了後にだけ 'cache_hit' になる。
  it('does not let an invalidated load install or clear a newer load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    let oldLoadSignal: AbortSignal | undefined;
    const loader = vi
      .fn<(signal: AbortSignal) => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce((signal) => {
        oldLoadSignal = signal;
        return oldLoad.promise;
      })
      .mockImplementationOnce(() => newLoad.promise);

    const oldLookup = cache.lookup(SCOPE, loader);
    await Promise.resolve();
    cache.invalidate(SCOPE);
    expect(oldLoadSignal?.aborted).toBe(false);
    const newLookup = cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    oldLoad.resolve(snapshot(1));
    await oldLookup.promise;

    expect(cache.lookup(SCOPE, loader).status).toBe('single_flight');
    newLoad.resolve(snapshot(2));
    await newLookup.promise;
    expect(cache.lookup(SCOPE, loader).status).toBe('cache_hit');
    expect(loader).toHaveBeenCalledTimes(2);
    cache.clear();
  });

  // 【補足】上と同様の状況で、古いスキャンが失敗した場合も新しいスキャンを消さないこと。
  it('does not let an old rejection clear a newer load', async () => {
    const cache = new PersistedSessionListCache(2_000, 50_000);
    const oldLoad = deferred<PersistedSessionListSnapshot>();
    const newLoad = deferred<PersistedSessionListSnapshot>();
    const loader = vi
      .fn<() => Promise<PersistedSessionListSnapshot>>()
      .mockImplementationOnce(() => oldLoad.promise)
      .mockImplementationOnce(() => newLoad.promise);

    const oldLookup = cache.lookup(SCOPE, loader);
    cache.invalidate(SCOPE);
    const newLookup = cache.lookup(SCOPE, loader);
    expect(newLookup.status).toBe('scan');
    oldLoad.reject(new Error('old failure'));
    await expect(oldLookup.promise).rejects.toThrow('old failure');
    expect(cache.lookup(SCOPE, loader).status).toBe('single_flight');
    newLoad.resolve(snapshot());
    await newLookup.promise;
    cache.clear();
  });

  // 【補足】保持上限 2 件。最初のスコープで 2 件を保持した後、2 つ目のスコープで 1 件を入れると上限を超えるため、
  // 完了時刻が最も古い 1 つ目が追い出される（advanceTimersByTimeAsync(1) で完了時刻に差を付けている）。
  // 1 つ目は再スキャン、2 つ目は命中のまま。
  it('evicts the oldest retained snapshot to honor the global cap', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(10_000, 2);
    const firstLoader = vi.fn(async () => snapshot(2));
    const secondLoader = vi.fn(async () => snapshot(1));
    await cache.lookup(SCOPE, firstLoader).promise;
    await vi.advanceTimersByTimeAsync(1);
    const secondScope = { ...SCOPE, workspaceCwd: '/workspace/two' };
    await cache.lookup(secondScope, secondLoader).promise;

    const reload = deferred<PersistedSessionListSnapshot>();
    const evictedLookup = cache.lookup(SCOPE, () => reload.promise);
    expect(evictedLookup.status).toBe('scan');
    expect(cache.lookup(secondScope, secondLoader).status).toBe('cache_hit');
    cache.clear();
    reload.resolve(snapshot(2));
    await evictedLookup.promise;
  });

  // 【補足】上限 3 件。1 つ目（2 件）＋ 2 つ目（2 件）で 1 つ目が追い出される。このとき保持件数のカウンタが
  // 正しく減っていれば、3 つ目（1 件）を入れても 2 つ目は追い出されず、2 つ目・3 つ目とも命中する。
  // カウンタが減らない不具合があると 2 つ目まで追い出されてしまう。
  it('reclaims retained-summary capacity when evicting a snapshot', async () => {
    vi.useFakeTimers();
    const cache = new PersistedSessionListCache(10_000, 3);
    const firstScope = { ...SCOPE, workspaceCwd: '/workspace/first' };
    const secondScope = { ...SCOPE, workspaceCwd: '/workspace/second' };
    const thirdScope = { ...SCOPE, workspaceCwd: '/workspace/third' };

    await cache.lookup(firstScope, async () => snapshot(2)).promise;
    await vi.advanceTimersByTimeAsync(1);
    await cache.lookup(secondScope, async () => snapshot(2)).promise;
    await cache.lookup(thirdScope, async () => snapshot(1)).promise;

    expect(cache.lookup(secondScope, async () => snapshot(2)).status).toBe(
      'cache_hit',
    );
    expect(cache.lookup(thirdScope, async () => snapshot(1)).status).toBe(
      'cache_hit',
    );
    cache.clear();
  });

  // 【補足】結果が保持上限（1 件）より大きければ、呼び出し元には返すがキャッシュはしない（次回も 'scan'）。
  it('serves but does not retain a snapshot larger than the cap', async () => {
    const cache = new PersistedSessionListCache(2_000, 1);
    const loader = vi.fn(async () => snapshot(2));
    await expect(cache.lookup(SCOPE, loader).promise).resolves.toMatchObject({
      sessions: expect.any(Array),
    });
    expect(cache.lookup(SCOPE, loader).status).toBe('scan');
    cache.clear();
  });

  // 【補足】期限切れタイマーが unref() されている（hasRef() が false＝タイマーがプロセス終了を妨げない）こと、
  // および clear() で保持値が消え、次の lookup が 'scan' になることを確認する。
  // setTimeout をスパイし、mock.results の最後の戻り値として作られたタイマーを取り出している。
  it('unrefs expiry timers and clears retained values', async () => {
    const cache = new PersistedSessionListCache(10_000, 50_000);
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    await cache.lookup(SCOPE, async () => snapshot()).promise;
    const timer = timerSpy.mock.results.at(-1)?.value as
      | ReturnType<typeof setTimeout>
      | undefined;
    expect(timer?.hasRef()).toBe(false);

    cache.clear();
    const retry = cache.lookup(SCOPE, async () => snapshot());
    expect(retry.status).toBe('scan');
    await retry.promise;
    cache.clear();
  });
});
