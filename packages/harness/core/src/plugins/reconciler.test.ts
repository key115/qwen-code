/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: reconciler.ts の「設定で宣言されたマーケットプレイス」と
// 「実際に登録済み（known_marketplaces）のマーケットプレイス」の突き合わせ（reconcile）を検証する。
// - diffMarketplaces(): 未登録（missing）・ソース変更（sourceChanged）・最新（upToDate）に分類する
// - reconcileMarketplaces(): 差分に応じて追加（addMarketplaceSource）や置換（replaceMarketplaceSource）を行う

// 【補足】モックの意図: marketplaceManager の実装は残しつつ（importOriginal で本物を取り込み、
// スプレッド `...actual` で展開）、git clone などの副作用を伴う 3 関数だけを偽物に差し替える。
const addMarketplaceSource = vi.hoisted(() => vi.fn());
const loadKnownMarketplacesConfig = vi.hoisted(() => vi.fn());
const replaceMarketplaceSource = vi.hoisted(() => vi.fn());

vi.mock('./management/marketplaceManager.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./management/marketplaceManager.js')
    >();
  return {
    ...actual,
    addMarketplaceSource,
    loadKnownMarketplacesConfig,
    replaceMarketplaceSource,
  };
});

// 【補足】トップレベル await（ESM で使える構文）でモック適用後のモジュールを動的に読み込む。
const { diffMarketplaces, reconcileMarketplaces } = await import(
  './reconciler.js'
);

// 【補足】既定状態: 'team' マーケットプレイスが old.git から登録済みで、置換は成功する。
beforeEach(() => {
  vi.clearAllMocks();
  loadKnownMarketplacesConfig.mockReturnValue({
    team: {
      source: { source: 'git', url: 'https://example.com/old.git' },
      installLocation: '/cache/team',
      lastUpdated: '2026-01-01T00:00:00.000Z',
      autoUpdate: true,
    },
  });
  replaceMarketplaceSource.mockResolvedValue({
    name: 'team',
    plugins: [],
  });
});

describe('reconcileMarketplaces', () => {
  // 【補足】設定上の URL が old.git → new.git に変わった場合、autoUpdate=false でも
  // ソースの置換（replace）は行う。自動更新の無効化は「内容の更新」を止めるものであって、
  // 宣言されたソースの変更まで無視してはいけないため。
  // 進捗コールバック onProgress に 'installing' → 'installed' の順で通知されることも確認する。
  it('reconciles a changed source even when marketplace auto-update is disabled', async () => {
    loadKnownMarketplacesConfig.mockReturnValue({
      team: {
        source: { source: 'git', url: 'https://example.com/old.git' },
        installLocation: '/cache/team',
        lastUpdated: '2026-01-01T00:00:00.000Z',
        autoUpdate: false,
      },
    });
    const declaredSource = {
      source: 'git' as const,
      url: 'https://example.com/new.git',
    };

    const onProgress = vi.fn();
    const result = await reconcileMarketplaces(
      {
        team: { name: 'team', source: declaredSource },
      },
      { onProgress },
    );

    expect(replaceMarketplaceSource).toHaveBeenCalledWith(
      'team',
      declaredSource,
    );
    expect(addMarketplaceSource).not.toHaveBeenCalled();
    expect(result.updated).toEqual(['team']);
    expect(onProgress).toHaveBeenNthCalledWith(1, {
      type: 'installing',
      name: 'team',
      action: 'update',
    });
    expect(onProgress).toHaveBeenNthCalledWith(2, {
      type: 'installed',
      name: 'team',
      action: 'update',
    });
  });

  // 【補足】オブジェクトのキーの順序が違うだけ（中身は同じ）なら変更なしと判定する。
  // JSON 文字列の単純比較だと誤って「変更あり」になり、毎回無駄な再取得が走ってしまう。
  it('treats structurally equal sources as unchanged regardless of key order', () => {
    const declaredSource = {
      url: 'https://example.com/team.git',
      source: 'git' as const,
      ref: 'main',
    };
    const materializedSource = {
      source: 'git' as const,
      ref: 'main',
      url: 'https://example.com/team.git',
    };

    const diff = diffMarketplaces(
      {
        team: { name: 'team', source: declaredSource },
      },
      {
        team: {
          source: materializedSource,
          installLocation: '/cache/team',
          lastUpdated: '2026-01-01T00:00:00.000Z',
          autoUpdate: false,
        },
      },
    );

    expect(diff).toEqual({
      missing: [],
      sourceChanged: [],
      upToDate: ['team'],
    });
  });
});
