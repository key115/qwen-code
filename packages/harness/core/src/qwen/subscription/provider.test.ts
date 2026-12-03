/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen サブスクリプション（会員）アカウントを「モデルプロバイダー」として
// 組み込む処理（./provider.ts と ./models.ts）のテスト。
// 仕組み: ログイン後、会員用ゲートウェイの URL とモデル一覧を settings.providers に
// 'qwen-subscription' エントリとして保存する。API キー欄にはダミー値を入れておき、
// 実際の認証は QwenSubscriptionSession が持つ更新可能なアクセストークン（Bearer）を毎回使う。
// テストでは session・transportManager・settingsService を必要最小限の偽オブジェクトにしている。
import { describe, expect, it, vi } from 'vitest';

import type { SettingsService } from '@qwen-code/resource';
import type { ModelTransportManager } from '../../provider/transport/modelTransportManager.js';
import { OPENAI_CHAT_COMPLETIONS } from '../../provider/transport/modelProtocol.js';
import { buildQwenSubscriptionProviderEntry } from './models.js';
import {
  composeQwenSubscriptionProvider,
  QwenSubscriptionProviderConfig,
} from './provider.js';
import type { QwenSubscriptionSession } from './session.js';

// 【補足】ログイン状態を切り替えられる偽セッション（isSignedIn と getAccessToken だけ実装）。
function fakeSession(
  signedIn = true,
): QwenSubscriptionSession {
  return {
    isSignedIn: () => signedIn,
    getAccessToken: vi.fn(async () => 'access-token'),
  } as unknown as QwenSubscriptionSession;
}

// 【補足】プロバイダー合成関数に渡すコンテキストを作る。value が settings に保存されたエントリ本体。
// transportManager はどのモデルも OpenAI Chat Completions 互換プロトコルで通信すると答える偽物。
// `'user' as const` はリテラル型 'user' として扱わせる指定（string に広がらないようにする）。
function context(value: unknown) {
  return {
    providerId: 'qwen-subscription',
    value,
    transportManager: {
      resolve: () => ({ protocol: OPENAI_CHAT_COMPLETIONS }),
    } as unknown as ModelTransportManager,
    settingsService: {} as SettingsService,
    scope: 'user' as const,
  };
}

describe('buildQwenSubscriptionProviderEntry', () => {
  // 【補足】保存用エントリに、会員ゲートウェイの URL、プレースホルダーの API キー
  // （QWEN_SUBSCRIPTION_DYNAMIC_TOKEN: 実行時にトークンへ置き換えられる目印）、表示名が入ること、
  // 既知のモデルには表示名（Qwen 3.8 Flash）が付き、未知のモデルは model 名だけになることを確認する。
  it('persists the membership gateway and catalog with a placeholder key', () => {
    const entry = buildQwenSubscriptionProviderEntry([
      'qwen3.8-flash',
      'custom-model',
    ]);

    expect(entry.providerId).toBe('qwen-subscription');
    expect(entry.value).toMatchObject({
      protocol: 'openai',
      baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
      apiKey: 'QWEN_SUBSCRIPTION_DYNAMIC_TOKEN',
      displayName: 'Qwen Account',
      models: [
        { model: 'qwen3.8-flash', displayName: 'Qwen 3.8 Flash' },
        { model: 'custom-model' },
      ],
    });
  });
});

describe('composeQwenSubscriptionProvider', () => {
  // 【補足】ログイン中なら settings のエントリからプロバイダーを組み立てる。
  // モデルキーは「プロバイダーID/モデル名」形式になり、並び順は保存順（flash, max）ではなく
  // models.ts の orderSubscriptionModels による推奨順（max が先）になることも確認している。
  it('builds a settings-backed provider when the account is signed in', async () => {
    const provider = composeQwenSubscriptionProvider(
      context({
        baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
        models: [{ model: 'qwen3.8-flash' }, { model: 'qwen3.8-max' }],
      }),
      fakeSession(true),
    );

    expect(provider?.providerId).toBe('qwen-subscription');
    const models = await provider!.listModels();
    expect(models.map((model) => model.key)).toEqual([
      'qwen-subscription/qwen3.8-max',
      'qwen-subscription/qwen3.8-flash',
    ]);
  });

  // 【補足】ログアウト中は settings にエントリが残っていてもプロバイダーを作らない（認証できないため）。
  it('builds nothing while signed out', () => {
    const provider = composeQwenSubscriptionProvider(
      context({ models: [{ model: 'qwen3.8-max' }] }),
      fakeSession(false),
    );

    expect(provider).toBeUndefined();
  });

  // 【補足】モデルが空、またはエントリ自体が無い不正な設定では、例外を投げずに undefined を返す。
  it('ignores a malformed entry', () => {
    expect(
      composeQwenSubscriptionProvider(context({ models: [] }), fakeSession()),
    ).toBeUndefined();
    expect(
      composeQwenSubscriptionProvider(context(undefined), fakeSession()),
    ).toBeUndefined();
  });
});

describe('QwenSubscriptionProviderConfig', () => {
  // 【補足】Bearer トークンの取得方法を検証する:
  //   - 同期版 getBearer() は undefined（トークンは非同期にしか取れないため）
  //   - 非同期版 getBearerAsync() はセッションからトークンを取得する
  //   - refreshBearer('rejected-token') は、サーバーに拒否されたトークンを第 2 引数で渡して
  //     セッションに更新させる（同じ失効トークンを再利用しないため）
  it('reads and renews the session bearer', async () => {
    const getAccessToken = vi.fn(async () => 'access-token');
    const config = new QwenSubscriptionProviderConfig({
      models: [],
      session: { getAccessToken } as unknown as QwenSubscriptionSession,
    });

    expect(config.providerId).toBe('qwen-subscription');
    expect(config.getBearer()).toBeUndefined();
    await expect(config.getBearerAsync()).resolves.toBe('access-token');

    await config.refreshBearer('rejected-token');
    expect(getAccessToken).toHaveBeenLastCalledWith(undefined, 'rejected-token');
  });
});
