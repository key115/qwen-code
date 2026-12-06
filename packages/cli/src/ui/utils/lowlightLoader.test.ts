/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The loader keeps top-level module state (lowlightInstance, in-flight
 * promise, last-failure timestamp). `test-setup.ts` primes that state once
 * per test worker, so to exercise the load / failure / cooldown / shape-check
 * branches we need a fresh module copy per test plus a mock of `lowlight`.
 *
 * `vi.resetModules()` clears the module cache so the next dynamic
 * `await import('./lowlightLoader.js')` re-runs the file with all state
 * reset to zero. `vi.doMock('lowlight', ...)` injects the desired upstream
 * shape for the dynamic `import('lowlight')` inside `loadLowlight`.
 *
 * 日本語
 * ローダーはトップレベルのモジュール状態（lowlightInstance、読み込み中の Promise、最後の失敗時刻）を持つ。
 * `test-setup.ts` がテストワーカーごとに一度その状態を温めてしまうので、読み込み・失敗・クールダウン・
 * 形状チェックの各分岐を試すには、テストごとにモジュールの新しいコピーと `lowlight` のモックが必要になる。
 *
 * `vi.resetModules()` はモジュールキャッシュを消すので、次の動的 `await import('./lowlightLoader.js')` で
 * ファイルが再実行され、状態がすべて初期値に戻る。`vi.doMock('lowlight', ...)` は、`loadLowlight` 内の
 * 動的 `import('lowlight')` が受け取る上流モジュールの形を差し込む。
 * 【補足】このファイルの役割: ./lowlightLoader.ts（コードブロックの色付けに使う lowlight を遅延読み込み
 * するローダー）のテスト。初回読み込み、同時呼び出しの重複排除、API 形状の検査、失敗時のクールダウン
 * （30 秒間は再試行せず失敗を返す）と、その後の再試行を検証する。CodeColorizer.tsx などが利用する。
 * vi.mock ではなく vi.doMock を使うのは、巻き上げ（hoist）されず、各テスト内で異なるモックを設定できるため。
 */

describe('lowlightLoader', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('lowlight');
    vi.resetModules();
  });

  // 【補足】lowlight インスタンスの偽物。ローダーが形状チェックで要求する 3 つのメソッドを持つ。
  function makeLowlightInstance() {
    return {
      registered: vi.fn(() => true),
      highlight: vi.fn(() => ({ type: 'root', children: [] })),
      highlightAuto: vi.fn(() => ({ type: 'root', children: [] })),
    };
  }

  it('resolves with a Lowlight instance on first successful load', async () => {
    const instance = makeLowlightInstance();
    vi.doMock('lowlight', () => ({
      createLowlight: vi.fn(() => instance),
      common: {},
    }));

    const mod = await import('./lowlightLoader.js');
    expect(mod.getLowlightInstance()).toBeNull();

    const loaded = await mod.loadLowlight();
    expect(loaded).toBe(instance);
    expect(mod.getLowlightInstance()).toBe(instance);
    expect(mod.isLowlightCoolingDown()).toBe(false);
  });

  it('dedupes concurrent in-flight loads to a single dynamic import', async () => {
    const instance = makeLowlightInstance();
    const createLowlight = vi.fn(() => instance);
    vi.doMock('lowlight', () => ({ createLowlight, common: {} }));

    const mod = await import('./lowlightLoader.js');
    const [a, b, c] = await Promise.all([
      mod.loadLowlight(),
      mod.loadLowlight(),
      mod.loadLowlight(),
    ]);

    expect(a).toBe(instance);
    expect(b).toBe(instance);
    expect(c).toBe(instance);
    // The factory is only called once across the three concurrent callers —
    // proves the in-flight `lowlightLoad` promise is reused.
    // 3 つの同時呼び出しを通じてファクトリは 1 回しか呼ばれない — 読み込み中の `lowlightLoad` Promise が
    // 再利用されていることの証明。
    expect(createLowlight).toHaveBeenCalledTimes(1);
  });

  it('rejects and latches on upstream API-shape mismatch', async () => {
    // Simulate a future lowlight release that renames `highlightAuto`.
    // 将来の lowlight のリリースで `highlightAuto` の名前が変わった状況を模擬する。
    const brokenInstance = {
      registered: vi.fn(() => true),
      highlight: vi.fn(() => ({ type: 'root', children: [] })),
      // highlightAuto missing — shape check must fail
      // highlightAuto が無い — 形状チェックは失敗しなければならない
    };
    vi.doMock('lowlight', () => ({
      createLowlight: vi.fn(() => brokenInstance),
      common: {},
    }));

    const mod = await import('./lowlightLoader.js');
    await expect(mod.loadLowlight()).rejects.toThrow(
      /lowlight instance does not match expected API/,
    );
    expect(mod.getLowlightInstance()).toBeNull();
    // After the failure callers should see the cooldown latch on so they
    // short-circuit the next render without retrying the broken import.
    // 失敗後、呼び出し側からはクールダウンのラッチ（固定フラグ）がオンに見えるべき。そうすれば次の描画で
    // 壊れた import を再試行せず、即座に打ち切れる。
    expect(mod.isLowlightCoolingDown()).toBe(true);
  });

  it('caches rejection within the cooldown window and skips re-import', async () => {
    const importErr = new Error('chunk not found');
    const createLowlight = vi.fn(() => {
      throw importErr;
    });
    vi.doMock('lowlight', () => ({ createLowlight, common: {} }));

    const mod = await import('./lowlightLoader.js');
    await expect(mod.loadLowlight()).rejects.toThrow('chunk not found');
    expect(mod.isLowlightCoolingDown()).toBe(true);

    // A subsequent call inside the cooldown window must return the cached
    // rejection without re-invoking the dynamic import.
    // クールダウン期間内の後続呼び出しは、動的 import を再実行せず、キャッシュした失敗を返さなければならない。
    await expect(mod.loadLowlight()).rejects.toThrow('chunk not found');
    expect(createLowlight).toHaveBeenCalledTimes(1);
  });

  // 【補足】一時的な失敗（ファイルを開きすぎ EMFILE など）は、クールダウン経過後の再試行で回復できること。
  it('retries after the cooldown elapses and recovers on transient failure', async () => {
    const instance = makeLowlightInstance();
    let attempt = 0;
    const createLowlight = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('EMFILE: too many open files');
      }
      return instance;
    });
    vi.doMock('lowlight', () => ({ createLowlight, common: {} }));

    const mod = await import('./lowlightLoader.js');
    await expect(mod.loadLowlight()).rejects.toThrow(/EMFILE/);
    expect(mod.isLowlightCoolingDown()).toBe(true);

    // Advance past the 30s cooldown window.
    // 30 秒のクールダウン期間を過ぎるまで時間を進める（フェイクタイマー）。
    await vi.advanceTimersByTimeAsync(30_001);
    expect(mod.isLowlightCoolingDown()).toBe(false);

    // Next call retries and now succeeds.
    // 次の呼び出しで再試行し、今度は成功する。
    const loaded = await mod.loadLowlight();
    expect(loaded).toBe(instance);
    expect(createLowlight).toHaveBeenCalledTimes(2);
  });
});
