/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: useDaemonResource.ts（デーモンから非同期に取得するリソースの data / loading / error を
// 管理する汎用 React フック。useDaemonMcp・useDaemonSkills・useDaemonProviders など多くのフックの土台）の単体テスト。
// 検証の観点:
//   1. autoLoad / enabled による読み込みの有無
//   2. デーモン利用不可（availability）中はリクエストを出さず、キャッシュを保持し、復帰後に自動再取得すること
//   3. エラーの保持と、再試行成功でのクリア
//   4. 競合状態（race condition）対策: 古いリクエストの結果（成功・失敗とも）が新しい状態を上書きしないこと
// 非同期の完了順を制御するため、外部から resolve/reject できる Promise（createDeferred）を多用している。

// 【補足】デーモンの可用性（'available' / 'unavailable' など）を返すコンテキストをモックする。
// state を書き換えて再描画すると、接続断・復帰を再現できる。
const availability = vi.hoisted(() => ({ state: 'available' }));
vi.mock('../../availability-context', () => ({
  useDaemonAvailability: () => availability.state,
  useDaemonAvailabilityController: () => undefined,
}));

// 【補足】外部から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に相当）。
function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useDaemonResource', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    availability.state = 'available';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】autoLoad: true なら描画時に load() を呼び、結果が data に入り loading が false に戻ること。
  it('loads data on autoLoad', async () => {
    const load = vi.fn().mockResolvedValue('hello');
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;

    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(result?.data).toBe('hello');
    expect(result?.loading).toBe(false);
  });

  // 【補足】デーモンが利用不可の間:
  //   - reload() してもリクエストを出さない（load は 1 回のまま）
  //   - 取得済みのデータ（'cached'）を保持し、エラーにもしない
  // 利用可能に戻ると reload が作り直され、autoLoad の effect で自動的に再取得する（'fresh'）。
  it('keeps cached data while paused and refreshes automatically after recovery', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce('cached')
      .mockResolvedValue('fresh');
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;
    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true });
      return null;
    }
    await act(async () => {
      root.render(<TestComponent />);
    });
    expect(result?.data).toBe('cached');
    availability.state = 'unavailable';
    await act(async () => {
      root.render(<TestComponent />);
    });
    await act(async () => {
      await result?.reload();
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(result?.data).toBe('cached');
    expect(result?.error).toBeUndefined();
    availability.state = 'available';
    await act(async () => {
      root.render(<TestComponent />);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(result?.data).toBe('fresh');
  });

  // 【補足】enabled: false なら autoLoad: true でも読み込まないこと。
  it('does not load when enabled is false', async () => {
    const load = vi.fn().mockResolvedValue('hello');
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;

    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true, enabled: false });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(load).not.toHaveBeenCalled();
    expect(result?.data).toBeUndefined();
  });

  // 【補足】reloadWithOutcome() は「取得できなかった」理由が「より新しい要求に追い越された（superseded）」のか
  // 「そもそも実行できない（無効化中・利用不可）」のかを区別して返す。後者の 2 パターンで
  // superseded: false・load 未呼び出し・エラー無しになることを検証する。呼び出し側はこの区別で
  // 「結果を待ち直すべきか」を判断する【推測】。
  it.each([
    { enabled: false, availability: 'available' },
    { enabled: true, availability: 'unavailable' },
  ])(
    'distinguishes an unavailable reload from supersession: %o',
    async (state) => {
      availability.state = state.availability;
      const load = vi.fn().mockResolvedValue('hello');
      let result: ReturnType<typeof useDaemonResource<string>> | undefined;
      function TestComponent() {
        result = useDaemonResource(load, { enabled: state.enabled });
        return null;
      }
      await act(async () => root.render(<TestComponent />));

      await expect(result!.reloadWithOutcome()).resolves.toEqual({
        data: undefined,
        superseded: false,
      });
      expect(load).not.toHaveBeenCalled();
      expect(result?.error).toBeUndefined();
    },
  );

  // 【補足】load が失敗したら error に入り loading が false になること。reload() 自体は reject せず
  // undefined で解決する（エラーは状態として扱う）ことも確認している。
  it('reports error on load failure', async () => {
    const load = vi.fn().mockRejectedValue(new Error('network error'));
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;

    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    await act(async () => {
      await expect(result!.reload()).resolves.toBeUndefined();
    });

    expect(result?.error?.message).toBe('network error');
    expect(result?.loading).toBe(false);
  });

  // 【補足】失敗後の再試行が処理中（loading=true）の間も、確定済みのエラーを消さずに保持し、
  // 再試行が成功した時点でエラーをクリアしてデータを入れることを検証する。
  // useDaemonOverloadPause はこの性質に依存し、再試行中に古い過負荷データを復活させないようにしている。
  it('keeps a settled failure through a pending retry until recovery', async () => {
    const retry = createDeferred<string>();
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('502 from proxy'))
      .mockImplementationOnce(() => retry.promise);
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;

    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render(<TestComponent />);
    });
    expect(result?.error?.message).toBe('502 from proxy');

    let pending: Promise<string | undefined> | undefined;
    act(() => {
      pending = result!.reload();
    });
    expect(result?.loading).toBe(true);
    expect(result?.error?.message).toBe('502 from proxy');

    await act(async () => {
      retry.resolve('healthy');
      await pending;
    });
    expect(result).toMatchObject({
      data: 'healthy',
      loading: false,
      error: undefined,
    });
  });

  // 【補足】2 つの reloadWithOutcome() を続けて呼び（older → newer）、それぞれの結果が自分のものになることを検証する:
  //   1. newer が失敗 → newer の結果に latestError が入る（superseded: false）
  //   2. 後から older が失敗 → older は superseded: true で、エラーは返さず状態も上書きしない
  //   3. 利用不可になってからの呼び出しは load を呼ばず、error: undefined を返す（直前のエラーを流用しない）
  // finally で保留中の Promise をすべて解決し、次のテストに未完了の処理を残さないようにしている。
  it('keeps errors specific to each reload outcome', async () => {
    const olderRequest = createDeferred<string>();
    const newerRequest = createDeferred<string>();
    const load = vi
      .fn()
      .mockReturnValueOnce(olderRequest.promise)
      .mockReturnValueOnce(newerRequest.promise);
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;
    function TestComponent() {
      result = useDaemonResource(load, {});
      return null;
    }
    await act(async () => root.render(<TestComponent />));

    let older: Promise<unknown> | undefined;
    let newer: Promise<unknown> | undefined;
    act(() => {
      older = result!.reloadWithOutcome();
      newer = result!.reloadWithOutcome();
    });
    const latestError = new Error('latest failure');

    try {
      await act(async () => {
        newerRequest.reject(latestError);
        await newer;
      });
      expect(await newer).toEqual({
        data: undefined,
        superseded: false,
        error: latestError,
      });

      await act(async () => {
        olderRequest.reject(new Error('older failure'));
        await older;
      });
      expect(await older).toEqual({
        data: undefined,
        superseded: true,
        error: undefined,
      });
      expect(result?.error).toBe(latestError);

      availability.state = 'unavailable';
      await act(async () => root.render(<TestComponent />));
      await expect(result!.reloadWithOutcome()).resolves.toEqual({
        data: undefined,
        superseded: false,
        error: undefined,
      });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        olderRequest.resolve('cleanup');
        newerRequest.resolve('cleanup');
        await Promise.all([older, newer]);
      });
    }
  });

  // 【補足】読み込み中に replaceData() でデータを差し替えた場合（例: 保存直後に保存結果を反映）、
  // 後から完了した読み込みの古い値（'stale values'）で上書きしないことを検証する。
  // 実装は replaceData でリクエスト番号を進め、進行中の読み込みの結果を捨てる。
  it('keeps replacement data when an in-flight read settles', async () => {
    const pending = createDeferred<string>();
    const load = vi.fn(() => pending.promise);
    let result: ReturnType<typeof useDaemonResource<string>> | undefined;
    function TestComponent() {
      result = useDaemonResource(load, { autoLoad: true });
      return null;
    }
    await act(async () => root.render(<TestComponent />));
    expect(result?.loading).toBe(true);

    act(() => result!.replaceData('saved values'));
    await act(async () => pending.resolve('stale values'));

    expect(result?.data).toBe('saved values');
    expect(result?.loading).toBe(false);
    expect(result?.error).toBeUndefined();
  });

  // 【補足】2 回連続で reload し、新しい方（2 回目）が先に完了した後に古い方（1 回目）が完了しても、
  // 古い結果でデータを上書きしないことを検証する（リクエスト番号 requestSeqRef による制御）。
  it('stale response does not overwrite fresh data', async () => {
    const deferred1 = createDeferred<string>();
    const deferred2 = createDeferred<string>();
    let callCount = 0;
    const load = vi.fn(() => {
      callCount++;
      return callCount === 1 ? deferred1.promise : deferred2.promise;
    });

    let result: ReturnType<typeof useDaemonResource<string>> | undefined;
    let reloadFn: (() => Promise<string | undefined>) | undefined;

    function TestComponent() {
      const r = useDaemonResource(load, { autoLoad: false, enabled: true });
      result = r;
      reloadFn = r.reload;
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    // Fire two reloads in quick succession
    // 2 回の reload を立て続けに発行する
    let p1: Promise<string | undefined> | undefined;
    let p2: Promise<string | undefined> | undefined;
    act(() => {
      p1 = reloadFn!();
      p2 = reloadFn!();
    });

    // Resolve the second (newer) request first
    // 2 回目（新しい方）のリクエストを先に完了させる
    await act(async () => {
      deferred2.resolve('fresh');
    });
    await act(async () => {
      await p2;
    });

    expect(result?.data).toBe('fresh');

    // Now resolve the first (stale) request — it should be ignored
    // 次に 1 回目（古い方）を完了させる —— その結果は無視されるはず
    await act(async () => {
      deferred1.resolve('stale');
    });
    await act(async () => {
      await p1;
    });

    expect(result?.data).toBe('fresh');
  });

  // 【補足】上と同様だが、古い方のリクエストが失敗した場合。古いエラーで error を立てたり
  // データを消したりしないことを検証する。
  it('stale error does not overwrite fresh data', async () => {
    const deferred1 = createDeferred<string>();
    const deferred2 = createDeferred<string>();
    let callCount = 0;
    const load = vi.fn(() => {
      callCount++;
      return callCount === 1 ? deferred1.promise : deferred2.promise;
    });

    let result: ReturnType<typeof useDaemonResource<string>> | undefined;
    let reloadFn: (() => Promise<string | undefined>) | undefined;

    function TestComponent() {
      const r = useDaemonResource(load, { autoLoad: false, enabled: true });
      result = r;
      reloadFn = r.reload;
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    let p1: Promise<string | undefined> | undefined;
    let p2: Promise<string | undefined> | undefined;
    act(() => {
      p1 = reloadFn!();
      p2 = reloadFn!();
    });

    // Resolve the second request successfully
    // 2 回目のリクエストを成功させる
    await act(async () => {
      deferred2.resolve('fresh');
    });
    await act(async () => {
      await p2;
    });

    expect(result?.data).toBe('fresh');
    expect(result?.error).toBeUndefined();

    // First request fails — should not set error state
    // 1 回目のリクエストが失敗する —— エラー状態にしてはならない
    await act(async () => {
      deferred1.reject(new Error('stale error'));
    });
    await act(async () => {
      await p1;
    });

    expect(result?.data).toBe('fresh');
    expect(result?.error).toBeUndefined();
  });
});
