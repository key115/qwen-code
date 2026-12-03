/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonProviders.ts（設定済みのモデルプロバイダー一覧と現在のモデルを
// デーモンの GET /workspace/providers から読み込み、設定変更イベントで再読み込みする React フック）の単体テスト。
// 検証の観点:
//   1. autoLoad 時の初回読み込みと、戻り値（providers / current）の正規化
//   2. settingsVersion（DaemonSessionProvider が SSE の設定変更イベントで加算する番号）が進んだら 1 回だけ再読み込み
//   3. enabled=false（例: ダイアログが閉じている）の間はイベントでも読み込まず、再び有効化したら追いつくこと
// useDaemonResource / useWorkspaceEventReload は本物を使い、フック同士の組み合わせ動作を確認している。

// Stable actions object (the real provider memoizes it) so the resource's
// `load`/`reload` identities stay put across renders — a fresh object each
// render would loop the auto-load effect. `signals` is a mutable holder so a
// test can advance `settingsVersion` between renders to drive the reload.
//
// 日本語
// actions オブジェクトは安定させる（本物の Provider もメモ化している）ことで、リソースの
// `load`/`reload` の参照がレンダーをまたいで変わらないようにする。レンダーごとに新しいオブジェクトだと
// 自動読み込みの effect が無限ループする。`signals` は可変の入れ物なので、テストはレンダーの合間に
// `settingsVersion` を進めて再読み込みを引き起こせる。
const { loadProviders, actions, signals } = vi.hoisted(() => {
  const fn = vi.fn();
  return {
    loadProviders: fn,
    actions: { loadProviders: fn },
    signals: { current: { settingsVersion: 1 } as { settingsVersion: number } },
  };
});
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => actions,
}));
vi.mock('../../session/DaemonSessionProvider.js', () => ({
  useDaemonWorkspaceEventSignals: () => signals.current,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonProviders } = await import('./useDaemonProviders.js');

describe('useDaemonProviders', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    loadProviders.mockReset();
    signals.current = { settingsVersion: 1 };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】autoLoad: true で 1 回読み込み、status（生データ）と providers / current（取り出し済み）を返すこと。
  it('auto-loads and normalizes the provider/current output', async () => {
    // `current` is a DaemonWorkspaceProviderCurrent object, not a bare id.
    // `current` は ID 文字列そのものではなく、DaemonWorkspaceProviderCurrent オブジェクト。
    const status = {
      providers: [{ authType: 'openai', models: [{ modelId: 'gpt-4o' }] }],
      current: { authType: 'openai', modelId: 'gpt-4o' },
    };
    loadProviders.mockResolvedValue(status);
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(loadProviders).toHaveBeenCalledTimes(1);
    expect(result?.status).toEqual(status);
    expect(result?.providers).toEqual(status.providers);
    expect(result?.current).toEqual({ authType: 'openai', modelId: 'gpt-4o' });
  });

  // 【補足】データ到着前（ここでは autoLoad 無しで読み込まない）でも providers が [] になり、
  // 画面側が undefined チェック無しで map などを呼べることを検証する。
  it('defaults providers to an empty array before data arrives', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;

    function TestComponent() {
      result = useDaemonProviders();
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    // No autoLoad → no request, and the normalized accessors stay safe.
    // autoLoad 無し → リクエストは送られず、正規化済みのアクセサ（providers 等）は安全な値のまま。
    expect(loadProviders).not.toHaveBeenCalled();
    expect(result?.providers).toEqual([]);
    expect(result?.current).toBeUndefined();
  });

  // 【補足】settingsVersion が 1 → 2 に進んだときにちょうど 1 回だけ再読み込みすること。
  // モデルの追加・削除は settings バージョンを上げるので、これでモデル一覧が同期される。
  it('reloads exactly once when settingsVersion advances', async () => {
    loadProviders.mockResolvedValue({
      providers: [{ authType: 'openai', models: [] }],
      current: undefined,
    });

    function TestComponent() {
      useDaemonProviders({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });
    // Auto-load only; the first settings-version observation must not reload.
    // 自動読み込みの 1 回だけ。settings バージョンを初めて観測した時点では再読み込みしてはならない。
    expect(loadProviders).toHaveBeenCalledTimes(1);

    signals.current = { settingsVersion: 2 };
    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    // The advance triggers a single reload — not zero, not one-per-render.
    // バージョンが進むと再読み込みはちょうど 1 回 —— 0 回でも、レンダーごとに 1 回でもない。
    expect(loadProviders).toHaveBeenCalledTimes(2);
  });

  // 【補足】ダイアログの開閉（open = autoLoad かつ enabled）を模したシナリオ:
  //   1. 閉じている間は読み込まない → 開いたら 1 回
  //   2. 閉じている間の設定変更イベントや手動 reload() は無視される（回数は 1 のまま）
  //   3. 変更イベントの後に開くと、自動読み込みの 1 回だけ（イベント分と二重にならない）→ 2 回
  //   4. 開いている間のイベントで再読み込み → 3 回、最新データが反映される
  //   5. 開いている間の手動 reload() → 4 回
  it('loads once per opening, ignores hidden events, and refreshes visible data', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;
    function TestComponent({ open }: { open: boolean }) {
      result = useDaemonProviders({ autoLoad: open, enabled: open });
      return null;
    }
    const render = async (open: boolean) => {
      await act(async () => root.render(<TestComponent open={open} />));
    };

    await render(false);
    expect(loadProviders).not.toHaveBeenCalled();
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(1);

    await render(false);
    signals.current.settingsVersion += 1;
    await render(false);
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(1);

    signals.current.settingsVersion += 1;
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(2);

    const status = {
      providers: [{ authType: 'openai', models: [{ modelId: 'new-model' }] }],
      current: undefined,
    };
    loadProviders.mockResolvedValue(status);
    signals.current.settingsVersion += 1;
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(3);
    expect(result?.providers).toEqual(status.providers);

    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(4);
    expect(result?.providers).toEqual([]);
  });

  // 【補足】autoLoad 無し（手動読み込みのみ）の場合: 手動 reload() で 1 回読み込んだ後、無効化中の設定変更は
  // 無視し、再び有効化された時点でその変更に追いつくため 1 回だけ再読み込みすることを検証する。
  it('preserves manual loading and catches up once when reenabled', async () => {
    loadProviders.mockResolvedValue({ providers: [], current: undefined });
    let result: ReturnType<typeof useDaemonProviders> | undefined;
    function TestComponent({ enabled }: { enabled: boolean }) {
      result = useDaemonProviders({ autoLoad: false, enabled });
      return null;
    }
    const render = async (enabled: boolean) => {
      await act(async () => root.render(<TestComponent enabled={enabled} />));
    };

    await render(true);
    expect(loadProviders).not.toHaveBeenCalled();
    await act(async () => {
      await result?.reload();
    });
    expect(loadProviders).toHaveBeenCalledTimes(1);
    await render(false);
    signals.current.settingsVersion += 1;
    await render(false);
    expect(loadProviders).toHaveBeenCalledTimes(1);
    await render(true);
    expect(loadProviders).toHaveBeenCalledTimes(2);
  });
});
