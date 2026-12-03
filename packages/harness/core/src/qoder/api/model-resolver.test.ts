/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./model-resolver.ts の 2 つの関数をテストする。
//   - toQoderModel: Qoder のモデルカタログ項目（QoderModelCatalogEntry）を、
//     アプリ共通のモデル型（Model: capabilities / limits / defaultModelConfig を持つ）へ変換する。
//   - createQoderModelResolver: QoderClient 経由でカタログを取得し、TTL（60 秒）付きでキャッシュする
//     リゾルバー。取得結果は引数の `models` 配列にも書き戻され、同期的に参照する既存の
//     CustomModelSelector（/model コマンドのモデル選択）がそのまま動くようにしている。
// QoderClient は本物を使わず、必要なメソッド（auth.getStatus と models.list）だけを持つ
// 偽オブジェクトを `as unknown as QoderClient` で型を合わせて渡す（ネットワーク通信なし）。
import { describe, expect, it, vi } from 'vitest';

import type { QoderClient } from './client/qoderClient.js';
import type { QoderModelCatalogEntry } from './model-catalog.js';
import {
  createQoderModelResolver,
  toQoderModel,
} from './model-resolver.js';

// 【補足】テスト用カタログ項目のファクトリ。既定は画像入力・推論対応の qwen-max（200K/1M の 2 段階）。
function entry(
  overrides: Partial<QoderModelCatalogEntry> = {},
): QoderModelCatalogEntry {
  return {
    key: 'qwen-max',
    displayName: 'Qwen Max',
    enabled: true,
    isDefault: false,
    isVision: true,
    isReasoning: true,
    contextWindows: [200_000, 1_000_000],
    defaultContextWindow: 1_000_000,
    maxInputTokens: 180_000,
    maxOutputTokens: 32_000,
    reasoning: {
      efforts: ['low', 'high'],
      defaultEffort: 'low',
      canDisable: true,
    },
    ...overrides,
  };
}

// 【補足】ログイン済み（state: 'authenticated'）の偽 QoderClient を作る。
// models.list は引数で受け取った関数を使うので、テストごとに成功・失敗・呼び出し回数を制御できる。
// `as unknown as QoderClient` は型を強制変換する TypeScript のイディオム（Java のキャストより強引で、
// 実行時チェックは一切ない）。テストで使わないメソッドを省略するために使っている。
function clientWithCatalog(
  list: () => Promise<QoderModelCatalogEntry[]>,
): QoderClient {
  return {
    api: {
      auth: {
        getStatus: async () => ({
          region: 'global',
          state: 'authenticated',
          canRefresh: true,
        }),
      },
      models: { list },
    },
  } as unknown as QoderClient;
}

describe('toQoderModel', () => {
  // 【補足】既定の項目を変換し、主要なフィールドが正しく写像されることを確認する。
  // ポイント: canDisable: true のモデルは推論を無効化できるため、supportedEfforts の先頭に
  // 'none' が追加される（['low','high'] → ['none','low','high']）。
  // また Qoder モデルは常に tools: true（Tool Calling 対応）として扱われる。
  it('maps catalog capabilities, limits, and defaults', () => {
    const model = toQoderModel(entry());

    expect(model).toMatchObject({
      source: 'qoder',
      key: 'qwen-max',
      displayName: 'Qwen Max',
      enabled: true,
      capabilities: {
        tools: true,
        vision: true,
        reasoning: {
          supported: true,
          supportedEfforts: ['none', 'low', 'high'],
        },
        contextWindows: [{ tokens: 200_000 }, { tokens: 1_000_000 }],
      },
      limits: {
        maxContextTokens: 1_000_000,
        maxOutputTokens: 32_000,
      },
      defaultModelConfig: {
        reasoning: { effort: 'low' },
        context: { contextWindow: 1_000_000 },
      },
    });
  });

  // 【補足】上限（limits.maxContextTokens）は最大の段階（1M）を採用し、maxInputTokens（180K）には
  // 引きずられないこと。一方、既定のコンテキストウィンドウ（200K）は defaultModelConfig に残ることを確認する。
  // 上限と既定値を分けることで、ユーザーは既定 200K のまま後から 1M に切り替えられる。
  it('uses the largest context tier as the limit and keeps the default', () => {
    const model = toQoderModel(
      entry({
        contextWindows: [200_000, 400_000, 1_000_000],
        defaultContextWindow: 200_000,
        maxInputTokens: 180_000,
      }),
    );

    expect(model.limits.maxContextTokens).toBe(1_000_000);
    expect(model.defaultModelConfig).toMatchObject({
      context: { contextWindow: 200_000 },
    });
    expect(model.capabilities.contextWindows.map(({ tokens }) => tokens)).toEqual(
      [200_000, 400_000, 1_000_000],
    );
  });

  // 【補足】カタログが努力度を返さない（空配列）場合は標準の low/medium/high を使う。
  // canDisable: false なので 'none' は付かない。
  it('falls back to standard efforts when the catalog omits them', () => {
    const model = toQoderModel(
      entry({ reasoning: { efforts: [], canDisable: false } }),
    );

    expect(model.capabilities.reasoning.supportedEfforts).toEqual([
      'low',
      'medium',
      'high',
    ]);
  });
});

describe('createQoderModelResolver', () => {
  // 【補足】listModels() の結果が戻り値だけでなく、渡した `models` 配列にも書き戻されることを確認する。
  // 続く getModel() はキャッシュから返るので、list は 1 回しか呼ばれない。
  it('loads the catalog and writes it back for synchronous selectors', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const list = vi.fn(async () => [entry()]);
    const resolver = createQoderModelResolver(clientWithCatalog(list), models);

    const listed = await resolver.listModels();

    expect(listed.map((model) => model.key)).toEqual(['qwen-max']);
    expect(models.map((model) => model.key)).toEqual(['qwen-max']);
    expect(
      await resolver.getModel('qwen-max'),
    ).toMatchObject({ displayName: 'Qwen Max' });
    expect(list).toHaveBeenCalledTimes(1);
  });

  // 【補足】TTL 内の 2 回目は API を呼ばずキャッシュを返し、skipCache: true のときだけ強制再取得する。
  it('caches until skipCache is requested', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const list = vi.fn(async () => [entry()]);
    const resolver = createQoderModelResolver(clientWithCatalog(list), models);

    await resolver.listModels();
    await resolver.listModels();
    expect(list).toHaveBeenCalledTimes(1);

    await resolver.listModels({ skipCache: true });
    expect(list).toHaveBeenCalledTimes(2);
  });

  // 【補足】stale-while-revalidate（期限切れでも古い値を即返し、裏で再取得する）方式の検証。
  //   1. Date.now を 1_000_000 に固定して初回ロード（list 1 回目）
  //   2. 時刻を 61_001ms 進めて TTL（60_000ms）を超えさせる
  //   3. listModels() は待たずに古いカタログを即返す
  //   4. 裏で refresh が走り、vi.waitFor で list の 2 回目の呼び出しを待って確認する
  // /model コマンドの表示を毎回ネットワーク待ちにしないための仕組み。
  // finally で mockRestore し、Date.now のスパイが他テストへ漏れないようにしている。
  it('serves the stored catalog while refreshing it in the background', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const models: Array<ReturnType<typeof toQoderModel>> = [];
      const list = vi.fn(async () => [entry()]);
      const resolver = createQoderModelResolver(
        clientWithCatalog(list),
        models,
      );
      await resolver.listModels();
      expect(list).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_061_001);
      const cached = await resolver.listModels();
      expect(cached.map((model) => model.key)).toEqual(['qwen-max']);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    } finally {
      nowSpy.mockRestore();
    }
  });

  // 【補足】カタログに無い 'auto' モデルをリゾルバーが勝手に合成しないこと（isDefault のモデルがあっても）。
  // 実際のアカウントのカタログだけを一覧に出す方針の確認。
  it('does not synthesize auto from the catalog', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const resolver = createQoderModelResolver(
      clientWithCatalog(async () => [
        entry(),
        entry({ key: 'qwen-default', displayName: 'Qwen Default', isDefault: true }),
      ]),
      models,
    );

    const listed = await resolver.listModels();
    expect(listed.map((model) => model.key)).toEqual([
      'qwen-max',
      'qwen-default',
    ]);
    await expect(resolver.getModel('auto')).resolves.toBeUndefined();
  });

  // 【補足】未ログイン（state: 'missing'）なら models.list を呼ばずに空リストを返す。
  // 空カタログにすることで /model やセッション開始時のチェックが「使えないアカウント」と判断できる。
  it('does not resolve auto when no account is connected', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const list = vi.fn();
    const client = {
      api: {
        auth: {
          getStatus: async () => ({
            region: 'global',
            state: 'missing',
            canRefresh: false,
          }),
        },
        models: { list },
      },
    } as unknown as QoderClient;
    const resolver = createQoderModelResolver(client, models);

    await expect(resolver.listModels()).resolves.toEqual([]);
    await expect(resolver.getModel('auto')).resolves.toBeUndefined();
    expect(list).not.toHaveBeenCalled();
  });

  // 【補足】初回取得が例外（例: サインインが必要）でも listModels() は reject せず空配列で解決する。
  // 呼び出し側（UI）が例外処理をしなくてもクラッシュしないようにするため。
  it('stays empty when the catalog cannot be loaded', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const resolver = createQoderModelResolver(
      clientWithCatalog(async () => {
        throw new Error('sign-in required');
      }),
      models,
    );

    await expect(resolver.listModels()).resolves.toEqual([]);
    expect(models).toEqual([]);
    await expect(resolver.getModel('auto')).resolves.toBeUndefined();
  });

  // 【補足】1 回目は成功、2 回目（強制再取得）はネットワークエラーになるようモックを設定し、
  // 失敗しても直前の正常なカタログが保持されることを確認する（一時的な障害でモデル一覧が消えない）。
  // mockResolvedValueOnce / mockRejectedValueOnce は「次の 1 回だけ」の戻り値を順に積む vitest の API。
  it('keeps the last good catalog when a later refresh fails', async () => {
    const models: Array<ReturnType<typeof toQoderModel>> = [];
    const list = vi
      .fn()
      .mockResolvedValueOnce([entry()])
      .mockRejectedValueOnce(new Error('network'));
    const resolver = createQoderModelResolver(clientWithCatalog(list), models);

    await resolver.listModels();
    const afterRefresh = await resolver.listModels({ skipCache: true });

    expect(afterRefresh.map((model) => model.key)).toEqual(['qwen-max']);
  });
});
