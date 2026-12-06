/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { AsyncInitializer } from './asyncInitializer.js';

// 【補足】このファイルの役割: ./asyncInitializer.ts の AsyncInitializer のテスト。
// AsyncInitializer は「非同期に生成（create）→ 初期化（init）→ 破棄（dispose）」される
// リソースを 1 つ包むハンドルで、Framework（./appFramework.ts）がモデル転送マネージャー・
// スレッドマネージャー・Headless セッションなどを管理するのに使う。
// 主な API: whenCreated()（生成完了の Promise）、whenReady()（初期化完了の Promise）、
// get()（初期化済みなら同期で値を返し、未完了なら例外）、dispose() / whenDisposed()。
// 検証の焦点は、同じ Promise の共有、失敗時の後始末、dispose との競合（生成・初期化の途中で
// 破棄された場合）での確実な解放と、二重解放の防止。

// 【補足】外から resolve / reject できる Promise を作るヘルパー。生成や初期化の完了タイミングを
// テスト側で制御して、競合状態を再現するのに使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('AsyncInitializer', () => {
  // 【補足】生成完了（whenCreated）は初期化完了より先に公開され、何度呼んでも同じ Promise。
  // init は生成された値と AbortSignal を受けて 1 回だけ呼ばれ、init が終わるまで get() は失敗する。
  it('publishes creation before initialization and shares both results', async () => {
    const created = deferred<object>();
    const initialized = deferred<void>();
    const value = {};
    const init = vi.fn(() => initialized.promise);
    const resource = new AsyncInitializer({
      create: () => created.promise,
      init,
      dispose: () => {},
    });
    expect(resource.whenCreated()).toBe(resource.whenCreated());
    expect(init).not.toHaveBeenCalled();
    created.resolve(value);
    expect(await resource.whenCreated()).toBe(value);
    expect(init).toHaveBeenCalledExactlyOnceWith(
      value,
      expect.any(AbortSignal),
    );
    expect(() => resource.get()).toThrow('not yet initialized');
    expect(resource.isInitialized()).toBe(false);
    initialized.resolve();
    expect(await resource.whenReady()).toBe(value);
    expect(resource.get()).toBe(value);
    await resource.dispose();
  });

  // 【補足】init が失敗しても生成済みの値は dispose で 1 回だけ解放される（2 回 dispose しても 1 回）。
  it('releases a created object when initialization fails', async () => {
    const value = {};
    const failure = new Error('runtime initialization failed');
    const dispose = vi.fn();
    const resource = new AsyncInitializer({
      create: () => value,
      init: () => {
        throw failure;
      },
      dispose,
    });
    expect(await resource.whenCreated()).toBe(value);
    await expect(resource.whenReady()).rejects.toBe(failure);
    expect(() => resource.get()).toThrow('not yet initialized');
    await resource.dispose();
    await resource.dispose();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(value);
  });

  // 【補足】初期化中に dispose すると、まず AbortSignal で init に中断を通知し、init が終わるのを
  // 待ってから dispose を呼ぶ（events の順序で確認）。初期化中のオブジェクトを解放してしまう
  // 「使用中の解放」を防ぐため。whenReady は AbortError で reject される。
  it('cancels initialization and waits for it before releasing the object', async () => {
    const events: string[] = [];
    const resource = new AsyncInitializer({
      create: () => ({}),
      init: async (_value, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        events.push('initialization ended');
        signal.throwIfAborted();
      },
      dispose: () => {
        events.push('disposed');
      },
    });
    await resource.whenCreated();
    const ready = resource.whenReady();
    await resource.dispose();
    await expect(ready).rejects.toMatchObject({ name: 'AbortError' });
    expect(events).toEqual(['initialization ended', 'disposed']);
    expect(() => resource.whenCreated()).toThrow('disposed');
  });

  // 【補足】create はコンストラクタ内で即座に 1 回呼ばれ（遅延開始ではない）、
  // 待機者全員が同じ whenReady の Promise を共有する。init は省略可能。
  it('starts immediately and shares the result with all waiters', async () => {
    const pending = deferred<object>();
    const create = vi.fn(() => pending.promise);
    const resource = new AsyncInitializer({ create, dispose: vi.fn() });
    expect(create).toHaveBeenCalledTimes(1);
    expect(() => resource.get()).toThrow('not yet initialized');
    expect(resource.whenReady()).toBe(resource.whenReady());
    const value = {};
    pending.resolve(value);
    expect(await resource.whenReady()).toBe(value);
    expect(resource.get()).toBe(value);
  });

  // 【補足】生成完了前に dispose した場合の流れ:
  // 1) dispose / whenDisposed は同じ Promise を返し、以後の whenReady / get は 'disposed' で即失敗
  // 2) 生成がまだなので dispose コールバックはまだ呼ばれない
  // 3) 遅れて生成が完了したら、その値を回収して dispose する（リーク防止）
  // 4) dispose コールバック（cleanup）が終わるまで closing は完了しない
  it('reclaims a late result after shutdown and blocks new consumers', async () => {
    const pending = deferred<object>();
    const cleanup = deferred<void>();
    const dispose = vi.fn(() => cleanup.promise);
    const resource = new AsyncInitializer({
      create: () => pending.promise,
      dispose,
    });
    const closing = resource.dispose();
    expect(resource.dispose()).toBe(closing);
    expect(resource.whenDisposed()).toBe(closing);
    expect(() => resource.whenReady()).toThrow('disposed');
    expect(() => resource.get()).toThrow('disposed');
    expect(dispose).not.toHaveBeenCalled();
    const value = {};
    pending.resolve(value);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledWith(value));
    let finished = false;
    void closing.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    cleanup.resolve();
    await closing;
    expect(resource.isInitialized()).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  // 【補足】破棄後に生成が完了した場合は init を始めず、生成された値をそのまま dispose する。
  it('does not start initialization when creation finishes after disposal', async () => {
    const pending = deferred<object>();
    const init = vi.fn();
    const dispose = vi.fn();
    const resource = new AsyncInitializer({
      create: () => pending.promise,
      init,
      dispose,
    });
    const ready = resource.whenReady();
    const closing = resource.dispose();
    const value = {};
    pending.resolve(value);
    await closing;
    await expect(ready).rejects.toMatchObject({ name: 'AbortError' });
    expect(init).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(value);
  });

  // 【補足】create が同期的に throw しても、コンストラクタからは例外を投げず、
  // 後で whenReady を待つ側に同じエラーを reject として渡す。値が無いので dispose は呼ばない。
  it('preserves synchronous creation errors for later waiters', async () => {
    const failure = new Error('initialization failed');
    const dispose = vi.fn();
    const resource = new AsyncInitializer({
      create: () => {
        throw failure;
      },
      dispose,
    });
    await expect(resource.whenReady()).rejects.toBe(failure);
    await resource.dispose();
    expect(dispose).not.toHaveBeenCalled();
  });

  // 【補足】dispose コールバックの失敗は dispose / whenDisposed の reject として保持され、
  // 再度 dispose しても同じ失敗を返すだけで後始末を再実行しない（二重解放を避ける）。
  it('preserves cleanup failures and does not repeat failed cleanup', async () => {
    const failure = new Error('cleanup failed');
    const dispose = vi.fn(() => {
      throw failure;
    });
    const resource = new AsyncInitializer({ create: () => ({}), dispose });
    await resource.whenReady();
    const closing = resource.dispose();
    await expect(closing).rejects.toBe(failure);
    expect(resource.dispose()).toBe(closing);
    await expect(resource.whenDisposed()).rejects.toBe(failure);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(resource.isInitialized()).toBe(false);
  });

  // 【補足】生成結果が undefined でも「初期化済み」と判定される。内部で
  // 「値が undefined なら未初期化」という番兵（sentinel）判定をしていないことの確認。
  it('supports a successful undefined result without using it as a state sentinel', async () => {
    const dispose = vi.fn();
    const resource = new AsyncInitializer({ create: () => undefined, dispose });
    await resource.whenReady();
    expect(resource.isInitialized()).toBe(true);
    expect(resource.get()).toBeUndefined();
    await resource.dispose();
    expect(dispose).toHaveBeenCalledWith(undefined);
  });

  // 【補足】dispose コールバックの中から再び resource.dispose() を呼ぶ（再入: reentrant）場合でも、
  // 外側と同じ Promise が返る。Promise を先に公開してからコールバックを呼ぶ実装であることの確認で、
  // これが無いと無限再帰や二重破棄になる。
  it('publishes the same close promise before invoking a reentrant cleanup', async () => {
    let reentrant: Promise<void> | undefined;
    const resource = new AsyncInitializer({
      create: () => ({}),
      dispose: () => {
        reentrant = resource.dispose();
      },
    });
    await resource.whenReady();
    const closing = resource.dispose();
    await closing;
    expect(reentrant).toBe(closing);
  });
});
