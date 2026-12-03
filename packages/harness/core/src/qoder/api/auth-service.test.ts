/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auth-service.ts（Qoder アカウントの認証サービス）のユニットテスト。
// Qoder は OAuth のデバイス認可フロー（device authorization flow）風の「ブラウザーでサインイン → CLI がポーリングでトークン取得」方式を使う。
// 検証対象:
// - startQoderDeviceLogin(): 認可 URL を即座に返し、裏でトークン取得エンドポイントをポーリングしてログインを完了させる。
// - getQoderAuthStatus(): 保存済み資格情報から missing / authenticated / refresh_required / expired を判定する。
// - ensureQoderAccessToken() / refreshQoderAccount(): 期限切れならリフレッシュトークンでアクセストークンを更新する。
// - listQoderAccounts(): 接続済みアカウントの一覧。
// 各テストは一時ディレクトリの資格情報ファイルを使い、fetchImpl（HTTP 呼び出し）をモックに差し替えて実サーバーに接続しない。
// 主な利用元: qoder/api/client/impl/auth/auth.ts（API クライアントのトークン取得）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ensureQoderAccessToken,
  getQoderAuthStatus,
  listQoderAccounts,
  refreshQoderAccount,
  resetQoderRefreshInFlightForTests,
  startQoderDeviceLogin,
} from './auth-service.js';
import type { QoderAccountInput } from './account.js';
import { QoderCredentialStore } from './credential-store.js';
import {
  QODER_ENV_AUTH_BASE_URL,
  QODER_ENV_OPENAPI_BASE_URL,
} from './regions.js';

// 【補足】認証サーバーと OpenAPI サーバーの URL を環境変数相当の値で上書きし、テスト用のダミーホストへ向ける。
// `[QODER_ENV_AUTH_BASE_URL]: ...` は計算プロパティ名（computed property name）で、定数の値をキー名として使う構文。
const ENV = {
  [QODER_ENV_AUTH_BASE_URL]: 'https://auth.test',
  [QODER_ENV_OPENAPI_BASE_URL]: 'https://openapi.test',
};

let tempDir: string;
let store: QoderCredentialStore;

// 【補足】各テストの前に新しい一時ディレクトリと資格情報ストアを作り、モジュール内に残る「実行中リフレッシュ」の共有状態もリセットする。
// （リセットしないと前のテストのリフレッシュ Promise を再利用してしまい、テスト同士が干渉する）
beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-auth-'));
  store = new QoderCredentialStore({
    filePath: path.join(tempDir, 'qoder_oauth_creds.json'),
  });
  resetQoderRefreshInFlightForTests();
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// 【補足】JSON ボディの Response を作るヘルパー。
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}

// 【補足】保存用アカウントデータのフィクスチャ。既定は 1 時間後に期限切れのアクセストークン。overrides で一部だけ上書きできる
// （Partial<T> は T の全プロパティを省略可能にした型）。
function account(
  overrides: Partial<QoderAccountInput> = {},
): QoderAccountInput {
  return {
    region: 'global',
    userId: 'user-1',
    userName: 'Ada',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 60 * 60 * 1_000,
    ...overrides,
  };
}

describe('Qoder auth service', () => {
  // 【補足】正常なデバイスログイン: 1 回目のポーリングは 404（まだブラウザーで承認されていない）、2 回目でトークン取得、
  // その後 /userinfo でユーザー名・メールを取得して、資格情報ストアに保存されることを確認。
  // authUrl は completion を待つ前に同期的に取得できる（UI に先に URL を表示するため）。
  it('completes a device login and persists the account', async () => {
    let polls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/deviceToken/poll')) {
        polls += 1;
        return polls === 1
          ? new Response('', { status: 404 })
          : jsonResponse({
              token: 'access-token',
              refresh_token: 'refresh-token',
              user_id: 'user-1',
              expires_in: 3600,
            });
      }
      if (url.includes('/userinfo')) {
        return jsonResponse({
          id: 'user-1',
          nick_name: 'Ada',
          email: 'ada@example.com',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const handle = startQoderDeviceLogin({
      region: 'global',
      env: ENV,
      fetchImpl,
      credentialStore: store,
      pollIntervalMs: 1,
    });

    expect(handle.authUrl).toContain('/device/selectAccounts');
    const result = await handle.completion;

    expect(result.account.userName).toBe('Ada');
    expect(result.account.email).toBe('ada@example.com');
    const saved = await store.getAccount('global');
    expect(saved?.accessToken).toBe('access-token');
    expect(saved?.refreshToken).toBe('refresh-token');
  });

  // 【補足】persist: false ではログイン結果を返すだけで、資格情報ファイルに保存しないことを確認。
  it('does not persist when persist is false', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/deviceToken/poll')) {
        return jsonResponse({
          token: 'access-token',
          refresh_token: 'refresh-token',
          user_id: 'user-1',
        });
      }
      return jsonResponse({ id: 'user-1', name: 'Ada' });
    });

    const result = await startQoderDeviceLogin({
      region: 'global',
      env: ENV,
      fetchImpl,
      credentialStore: store,
      persist: false,
      pollIntervalMs: 1,
    }).completion;

    expect(result.account.userId).toBe('user-1');
    await expect(store.getAccount('global')).resolves.toBeUndefined();
  });

  // 【補足】ポーリング中に cancel() を呼ぶと、completion が code: 'cancelled' で reject されることを確認。
  it('reports cancellation', async () => {
    const handle = startQoderDeviceLogin({
      region: 'global',
      env: ENV,
      credentialStore: store,
      fetchImpl: async () => new Response('', { status: 404 }),
      pollIntervalMs: 1,
    });
    handle.cancel();

    await expect(handle.completion).rejects.toMatchObject({
      code: 'cancelled',
    });
  });

  // 【補足】ブラウザーでの承認が来ないまま timeoutMs（20ms）を過ぎると、code: 'timeout' で失敗することを確認。
  it('reports timeout when the browser flow never completes', async () => {
    const handle = startQoderDeviceLogin({
      region: 'global',
      env: ENV,
      credentialStore: store,
      fetchImpl: async () => new Response('', { status: 404 }),
      pollIntervalMs: 1,
      timeoutMs: 20,
    });

    await expect(handle.completion).rejects.toMatchObject({ code: 'timeout' });
  });

  // 【補足】認証状態の判定:
  // 1. 資格情報なし → missing（リフレッシュ不可）。
  // 2. 有効期限内 → authenticated。
  // 3. アクセストークン期限切れ → refresh_required（リフレッシュトークンで更新できる）。
  // 4. リフレッシュトークンも期限切れ（refreshTokenExpiresAt: 1 は 1970 年＝過去）→ expired（再サインインが必要）。
  it('reports missing, authenticated, and refresh-required states', async () => {
    await expect(getQoderAuthStatus('global', { credentialStore: store })).resolves.toMatchObject(
      { state: 'missing', canRefresh: false },
    );

    await store.upsert(account());
    await expect(
      getQoderAuthStatus('global', { credentialStore: store }),
    ).resolves.toMatchObject({ state: 'authenticated', canRefresh: true });

    await store.upsert(account({ expiresAt: Date.now() - 1_000 }));
    await expect(
      getQoderAuthStatus('global', { credentialStore: store }),
    ).resolves.toMatchObject({ state: 'refresh_required' });

    await store.upsert(
      account({ expiresAt: Date.now() - 1_000, refreshTokenExpiresAt: 1 }),
    );
    await expect(
      getQoderAuthStatus('global', { credentialStore: store }),
    ).resolves.toMatchObject({ state: 'expired', canRefresh: false });
  });

  // 【補足】旧方式の PAT（Personal Access Token）で保存されたアカウントは、もうリフレッシュできないため expired 扱いとし、
  // リフレッシュを試みると「PAT サインインは非対応」というエラーになることを確認。
  // `as unknown as QoderAccountInput` は、現行の型に無い refreshKind を持つ古いデータを無理に渡すための二段階の型アサーション。
  it('treats legacy PAT accounts as requiring a browser sign-in', async () => {
    await store.upsert({
      ...account({ expiresAt: Date.now() - 1_000 }),
      refreshKind: 'pat',
    } as unknown as QoderAccountInput);

    await expect(
      getQoderAuthStatus('global', { credentialStore: store }),
    ).resolves.toMatchObject({ state: 'expired', canRefresh: false });

    await expect(
      refreshQoderAccount('global', { credentialStore: store }),
    ).rejects.toThrow(/PAT sign-in is no longer supported/);
  });

  // 【補足】期限切れのトークンを ensureQoderAccessToken() が自動でリフレッシュし、新しいトークンをストアに保存すること、
  // ユーザー名などリフレッシュ応答に含まれない情報は元の値を引き継ぐことを確認。
  it('refreshes an expiring token and updates the stored account', async () => {
    await store.upsert(account({ expiresAt: Date.now() - 1_000 }));
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        device_token: 'access-2',
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }),
    );

    const token = await ensureQoderAccessToken('global', {
      credentialStore: store,
      env: ENV,
      fetchImpl,
    });

    expect(token.accessToken).toBe('access-2');
    const saved = await store.getAccount('global');
    expect(saved?.refreshToken).toBe('refresh-2');
    expect(saved?.userName).toBe('Ada');
  });

  // 【補足】同時に 2 回リフレッシュを呼んでも、HTTP リクエストは 1 回だけになる（実行中の Promise を共有する）ことを確認。
  // リフレッシュトークンは 1 回使うと無効になる（ローテーション）ため、並行で 2 回使うと片方が失敗し、ログアウト状態になってしまう。
  // モックの fetch は 5ms 後に応答するので、2 つ目の呼び出しは 1 つ目が実行中のうちに来る。
  it('shares one in-flight refresh between concurrent callers', async () => {
    await store.upsert(account({ expiresAt: Date.now() - 1_000 }));
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(
            () =>
              resolve(
                jsonResponse({
                  device_token: 'access-2',
                  refresh_token: 'refresh-2',
                  expires_in: 3600,
                }),
              ),
            5,
          );
        }),
    );

    await Promise.all([
      refreshQoderAccount('global', {
        credentialStore: store,
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
      refreshQoderAccount('global', {
        credentialStore: store,
        env: ENV,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // 【補足】アカウントが無い場合は、code: 'invalid_grant'（新たなサインインが必要）で失敗することを確認。
  it('requires sign-in when no account exists', async () => {
    await expect(
      ensureQoderAccessToken('global', { credentialStore: store }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  // 【補足】保存済みアカウントがリージョン（global）をキーとして一覧に出ることを確認。
  it('lists the connected account', async () => {
    await store.upsert(account());

    await expect(
      listQoderAccounts({ credentialStore: store }),
    ).resolves.toMatchObject({
      global: { userId: 'user-1' },
    });
  });
});
