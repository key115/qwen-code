/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen サブスクリプションのログイン状態を管理する
// QwenSubscriptionSession（./session.ts）のテスト。セッションは次を担当する:
//   - signIn: デバイス認可フロー（./oauth-client.ts）を実行し、トークンをファイルへ保存
//   - getAccessToken: 推論リクエスト前に有効なトークンを返す（期限切れ/拒否済みならリフレッシュ）
//   - getModels: 会員ゲートウェイの /models からモデル一覧を取得し、失敗時はキャッシュを使う
//   - signOut: ローカルの認証情報を削除し、サーバー側でもトークンを失効させる
// ファイル操作は実ファイル（setConfigHomeDirOverride で設定ディレクトリを一時ディレクトリへ向ける）、
// HTTP はグローバル fetch のモック（mockResolvedValueOnce で応答を呼び出し順に積む）で検証する。
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setConfigHomeDirOverride } from '../../utils/paths.js';
import { getQwenSubscriptionCredentialsPath } from './oauth-config.js';
import { QwenSubscriptionSession } from './session.js';

const tokenPayload = {
  access_token: 'access-1',
  refresh_token: 'refresh-1',
  token_type: 'Bearer' as const,
  expires_in: 3600,
  scope: 'model:invoke profile:read',
};

let dir: string;

// 【補足】設定ホーム（通常 ~/.qwen）を一時ディレクトリに差し替え、本物のユーザー設定を汚さないようにする。
// afterEach で差し替えを解除し、fetch のスタブも戻し、一時ディレクトリを削除する。
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-subscription-'));
  setConfigHomeDirOverride(dir);
});

afterEach(async () => {
  setConfigHomeDirOverride(undefined);
  vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fetchMock(): ReturnType<typeof vi.fn<typeof fetch>> {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  return mock;
}

// 【補足】ログイン済み状態を再現するため、認証情報ファイルを直接書き込むヘルパー。
// 既定ではアクセストークンは 1 時間後まで有効。expiresAt や models を上書きして各シナリオを作る。
// `...(cond ? { models } : {})` は条件付きでプロパティを追加するスプレッドのイディオム。
async function writeCredentials(overrides: {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  models?: string[];
} = {}): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    getQwenSubscriptionCredentialsPath(),
    JSON.stringify({
      revision: 'revision-1',
      baseUrl: 'https://auth.qwen.ai',
      clientId: 'qwen-code-cli',
      ...(overrides.models ? { models: overrides.models } : {}),
      tokens: {
        access_token: overrides.accessToken ?? 'access-1',
        refresh_token: overrides.refreshToken ?? 'refresh-1',
        token_type: 'Bearer',
        scope: 'model:invoke profile:read',
        expires_in: 3600,
        expiresAt: overrides.expiresAt ?? Date.now() + 3_600_000,
      },
    }),
    'utf8',
  );
}

describe('QwenSubscriptionSession', () => {
  // 【補足】ログインの一連の流れ。fetch の 4 回の応答を順に用意する:
  //   1. デバイスコード発行  2. authorization_pending（未承認）  3. トークン発行  4. ユーザー情報
  // signIn のコールバックに user_code が渡される（UI がユーザーに表示する）こと、
  // 戻り値がユーザー情報であること、トークンがファイルに保存されることを確認する。
  it('runs the device flow and stores the token pair', async () => {
    const fetch = fetchMock()
      .mockResolvedValueOnce(
        jsonResponse({
          device_code: 'device-1',
          user_code: 'USER-1',
          verification_uri: 'https://chat.qwen.ai/device',
          verification_uri_complete:
            'https://chat.qwen.ai/device?user_code=USER-1',
          expires_in: 60,
          interval: 0.01,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ error: 'authorization_pending' }, 400),
      )
      .mockResolvedValueOnce(jsonResponse(tokenPayload))
      .mockResolvedValueOnce(
        jsonResponse({
          sub: 'user-1',
          name: 'Ada',
          email: 'ada@example.com',
          member_type: 'plus',
        }),
      );
    const session = new QwenSubscriptionSession();
    const devices: string[] = [];

    const info = await session.signIn((device) => {
      devices.push(device.user_code);
    });

    expect(devices).toEqual(['USER-1']);
    expect(info).toMatchObject({ email: 'ada@example.com', member_type: 'plus' });
    expect(session.isSignedIn()).toBe(true);
    const stored = JSON.parse(
      await fs.readFile(getQwenSubscriptionCredentialsPath(), 'utf8'),
    );
    expect(stored.tokens).toMatchObject({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  // 【補足】保存済みトークンが期限切れなら、推論前にリフレッシュして新トークンを返し、
  // ファイルにも新しいトークンと未来の期限を書き戻すことを確認する（次回起動時も使えるように）。
  it('refreshes an expired token before inference', async () => {
    await writeCredentials({ expiresAt: Date.now() - 1000 });
    fetchMock().mockResolvedValueOnce(
      jsonResponse({ ...tokenPayload, access_token: 'access-2' }),
    );

    const token = await new QwenSubscriptionSession().getAccessToken();

    expect(token).toBe('access-2');
    const stored = JSON.parse(
      await fs.readFile(getQwenSubscriptionCredentialsPath(), 'utf8'),
    );
    expect(stored.tokens.access_token).toBe('access-2');
    expect(stored.tokens.expiresAt).toBeGreaterThan(Date.now());
  });

  // 【補足】期限内でも、ゲートウェイに拒否されたトークン（第 2 引数 'access-1'）が保存値と一致すれば
  // リフレッシュする。サーバー側で失効したトークンを使い続けて 401 を繰り返すのを防ぐ。
  it('refreshes when the gateway rejected the stored token', async () => {
    await writeCredentials();
    fetchMock().mockResolvedValueOnce(
      jsonResponse({ ...tokenPayload, access_token: 'access-2' }),
    );

    const token = await new QwenSubscriptionSession().getAccessToken(
      undefined,
      'access-1',
    );

    expect(token).toBe('access-2');
  });

  // 【補足】/models が 401 を返したら、1 回だけトークンをリフレッシュして /models を再試行する。
  // 応答順: 401 → リフレッシュ成功 → モデル一覧。/models への呼び出しがちょうど 2 回であること、
  // 取得した一覧（cached: false）がファイルにもキャッシュとして保存されることを確認する。
  it('reloads the catalog once after an unauthorized models call', async () => {
    await writeCredentials();
    const fetch = fetchMock()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        jsonResponse({ ...tokenPayload, access_token: 'access-2' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'qwen3.8-max' }, { id: 'qwen3.8-flash' }],
        }),
      );

    const result = await new QwenSubscriptionSession().getModels();

    expect(result).toEqual({
      models: ['qwen3.8-max', 'qwen3.8-flash'],
      cached: false,
    });
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith('/models')),
    ).toHaveLength(2);
    const stored = JSON.parse(
      await fs.readFile(getQwenSubscriptionCredentialsPath(), 'utf8'),
    );
    expect(stored.models).toEqual(['qwen3.8-max', 'qwen3.8-flash']);
  });

  // 【補足】サーバーエラー（500）のときはファイルにキャッシュされたモデル一覧を cached: true で返す。
  // 一時的な障害でモデルが選べなくなるのを避けるため。
  it('falls back to the cached catalog on server errors', async () => {
    await writeCredentials({ models: ['qwen3.8-max'] });
    fetchMock().mockResolvedValueOnce(new Response(null, { status: 500 }));

    const result = await new QwenSubscriptionSession().getModels();

    expect(result).toEqual({ models: ['qwen3.8-max'], cached: true });
  });

  // 【補足】ログアウトでは、ローカルの認証情報ファイルを削除（fs.access が失敗する＝存在しない）し、
  // その後サーバーの revoke エンドポイントを呼ぶ。ローカル削除を先に行うことで、
  // 失効リクエストがネットワーク障害で失敗してもローカルはログアウト状態になる。
  it('removes local credentials before revoking remotely', async () => {
    await writeCredentials();
    const fetch = fetchMock().mockResolvedValueOnce(
      new Response(null, { status: 200 }),
    );
    const session = new QwenSubscriptionSession();

    await session.signOut();

    expect(session.isSignedIn()).toBe(false);
    await expect(
      fs.access(getQwenSubscriptionCredentialsPath()),
    ).rejects.toThrow();
    expect(String(fetch.mock.calls[0]![0])).toContain('/api/oauth/revoke');
  });
});
