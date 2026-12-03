/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder のログインに使う QoderOAuthClient（./oauth-client.ts）のテスト。
// Qoder のログインは「デバイス認可フロー + PKCE」方式:
//   1. createAuthorization() で nonce と verifier（秘密のランダム値）を作り、
//      verifier の SHA-256 ハッシュ（challenge）を載せた認可 URL をブラウザで開く
//   2. ユーザーがブラウザでアカウントを選択する間、pollToken() でサーバーを定期的に問い合わせる
//      （まだ完了していなければ HTTP 404 = pending）
//   3. 完了するとアクセストークン/リフレッシュトークンが返る
//   4. 期限切れ時は refresh() でトークンを更新する
// PKCE（Proof Key for Code Exchange）は、認可 URL を盗み見されても verifier を知らなければ
// トークンを取得できないようにする仕組み。
// ネットワークは fetchImpl オプションに偽関数を渡して差し替え、実際の HTTP 通信は行わない。
import { describe, expect, it, vi } from 'vitest';

import { QoderOAuthClient, QoderOAuthError } from './oauth-client.js';
import {
  QODER_ENV_AUTH_BASE_URL,
  QODER_ENV_OPENAPI_BASE_URL,
} from './regions.js';

// 【補足】環境変数でエンドポイントの URL を上書きできるため、テスト用のダミー URL を渡す。
// `[QODER_ENV_AUTH_BASE_URL]: ...` は計算プロパティ名（定数の値をキー名にする構文）。
const ENV = {
  [QODER_ENV_AUTH_BASE_URL]: 'https://auth.test',
  [QODER_ENV_OPENAPI_BASE_URL]: 'https://openapi.test',
};

// 【補足】JSON ボディを持つ Fetch API の Response オブジェクトを作るヘルパー（偽サーバー応答）。
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('QoderOAuthClient', () => {
  // 【補足】認可 URL の形式を検証する: アカウント選択ページへのパス、クライアント識別子 sourceType=QwenCode、
  // ハッシュ方式 S256、challenge と nonce が付いていること。
  // さらにプライバシー保護のため、マシン固有 ID（machine_id）が URL に含まれないことも確認する。
  it('builds a PKCE authorization URL without machine identity', () => {
    const client = new QoderOAuthClient({ region: 'global', env: ENV });
    const authorization = client.createAuthorization();

    expect(authorization.authUrl).toMatch(
      /^https:\/\/auth\.test\/device\/selectAccounts\?/,
    );
    const url = new URL(authorization.authUrl);
    expect(url.searchParams.get('sourceType')).toBe('QwenCode');
    expect(url.searchParams.get('challenge_method')).toBe('S256');
    expect(url.searchParams.get('client_id')).toBeTruthy();
    expect(url.searchParams.get('challenge')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBe(authorization.nonce);
    expect(authorization.authUrl).not.toContain('machine_id');
    expect(authorization.verifier).not.toBe('');
  });

  // 【補足】env を渡さない場合、cn（中国）リージョンでは既定の qoder.cn ドメインが使われることを確認する。
  it('builds a PKCE authorization URL for the cn region', () => {
    const client = new QoderOAuthClient({ region: 'cn' });
    const authorization = client.createAuthorization();

    expect(authorization.authUrl).toMatch(
      /^https:\/\/qoder\.cn\/device\/selectAccounts\?/,
    );
    expect(authorization.region).toBe('cn');
  });

  // 【補足】ポーリング API は「ユーザーがまだブラウザで承認していない」ことを 404 で表す。
  // これをエラーではなく { kind: 'pending' } と解釈すること、
  // およびリクエスト URL に nonce と verifier がクエリとして載ることを確認する。
  // fetchImpl.mock.calls[0][0] は「1 回目の呼び出しの第 1 引数（URL）」。
  it('treats HTTP 404 as a pending poll', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('', { status: 404 }));
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl,
    });

    await expect(
      client.pollToken({ nonce: 'nonce', verifier: 'verifier' }),
    ).resolves.toEqual({ kind: 'pending' });

    const url = String(fetchImpl.mock.calls[0][0]);
    expect(url).toContain('/api/v1/deviceToken/poll?');
    expect(url).toContain('nonce=nonce');
    expect(url).toContain('verifier=verifier');
  });

  // 【補足】ポーリング成功時の snake_case 応答（token / refresh_token / user_id / expires_in）が
  // camelCase の QoderTokenResponse に変換され、expires_in（秒）が絶対時刻 expiresAt（ミリ秒）になることを確認する。
  // `if (result.kind !== 'success') return;` は判別共用体（discriminated union）の型の絞り込みで、
  // 以降の行で TypeScript が result.token の存在を認識できるようにしている。
  it('maps a successful poll into a token response', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        token: 'access-token',
        refresh_token: 'refresh-token',
        user_id: 'user-1',
        user_name: 'Ada',
        expires_in: 3600,
      }),
    );
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl,
    });

    const result = await client.pollToken({
      nonce: 'nonce',
      verifier: 'verifier',
    });

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') return;
    expect(result.token.accessToken).toBe('access-token');
    expect(result.token.refreshToken).toBe('refresh-token');
    expect(result.token.userId).toBe('user-1');
    expect(result.token.expiresAt).toBeGreaterThan(Date.now());
  });

  // 【補足】リフレッシュ API はアクセストークンを token ではなく device_token というキーで返す。
  // その差異を吸収していることと、リクエストボディが { refresh_token } の JSON であることを確認する。
  it('maps the refreshed access token from device_token', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({
        device_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 60,
      }),
    );
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl,
    });

    const token = await client.refresh('old-refresh');

    expect(token.accessToken).toBe('new-access');
    expect(token.refreshToken).toBe('new-refresh');
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({
      refresh_token: 'old-refresh',
    });
  });

  // 【補足】リフレッシュが 401 で拒否された場合は code: 'invalid_grant' に分類する。
  // 呼び出し側（token-manager.ts）はこのコードを見て「再ログインが必要」と判断する。
  it('classifies a rejected refresh as invalid_grant', async () => {
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl: async () => new Response('', { status: 401 }),
    });

    await expect(client.refresh('expired')).rejects.toMatchObject({
      code: 'invalid_grant',
      status: 401,
    });
  });

  // 【補足】ユーザー情報 API のネストした organization オブジェクトが、
  // フラットな organizationId / organizationName に展開されることを確認する。
  it('maps userinfo with a nested organization', async () => {
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl: async () =>
        jsonResponse({
          id: 'user-1',
          nick_name: 'Ada',
          email: 'ada@example.com',
          organization: { org_id: 'org-1', org_name: 'Analytical Engines' },
        }),
    });

    await expect(client.fetchUserInfo('token')).resolves.toEqual({
      uid: 'user-1',
      nickName: 'Ada',
      email: 'ada@example.com',
      organizationId: 'org-1',
      organizationName: 'Analytical Engines',
    });
  });

  // 【補足】ネットワーク障害（fetch 自体の例外）は元のエラーオブジェクトのまま伝わる（rejects.toBe は同一参照の比較）。
  // 原因調査に必要なスタックやメッセージを失わないため。
  it('wraps network failures without losing the original error', async () => {
    const networkError = new Error('socket hang up');
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl: async () => {
        throw networkError;
      },
    });

    await expect(
      client.pollToken({ nonce: 'n', verifier: 'v' }),
    ).rejects.toBe(networkError);
  });

  // 【補足】ステータス 200 でもボディが JSON として解析できなければ QoderOAuthError（invalid_response）にする。
  it('throws an invalid_response error for malformed JSON', async () => {
    const client = new QoderOAuthClient({
      region: 'global',
      env: ENV,
      fetchImpl: async () =>
        new Response('not json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    await expect(
      client.pollToken({ nonce: 'n', verifier: 'v' }),
    ).rejects.toBeInstanceOf(QoderOAuthError);
  });
});
