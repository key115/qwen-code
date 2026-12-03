/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 有料会員（サブスクリプション）アカウントでログインするための
// OAuth クライアント QwenSubscriptionOAuthClient（./oauth-client.ts）のテスト。
// 方式は RFC 8628 の「デバイス認可グラント（Device Authorization Grant）」:
//   1. requestDeviceAuthorization() で device_code と user_code、確認用 URL を取得
//   2. ユーザーがブラウザで URL を開いて承認する
//   3. pollForToken() が承認されるまで token エンドポイントを interval 秒ごとに問い合わせ
//      （未承認の間は authorization_pending エラーが返る）
//   4. アクセストークン/リフレッシュトークンを取得。以後 refreshToken() で更新、revokeToken() で失効
// グローバルの fetch を vi.stubGlobal で偽物に差し替えており、実際には auth.qwen.ai へ通信しない。
// このクライアントは ./session.ts（QwenSubscriptionSession）から使われる。
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  QwenSubscriptionOAuthClient,
  QwenSubscriptionOAuthError,
} from './oauth-client.js';

// 【補足】デバイス認可エンドポイントの偽応答。interval: 0.01（秒）とすることでポーリング待ちを
// ほぼ 0 にし、テストを高速化している。
const devicePayload = {
  device_code: 'device-1',
  user_code: 'USER-1',
  verification_uri: 'https://chat.qwen.ai/device',
  verification_uri_complete: 'https://chat.qwen.ai/device?user_code=USER-1',
  expires_in: 60,
  interval: 0.01,
};

const tokenPayload = {
  access_token: 'access-1',
  refresh_token: 'refresh-1',
  token_type: 'Bearer' as const,
  expires_in: 3600,
  scope: 'model:invoke profile:read',
};

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

// 【補足】グローバル fetch をモック関数に置き換えて返す。vi.fn<typeof fetch>() と型引数を付けることで、
// mock.calls の要素（URL と RequestInit）に fetch と同じ型が付く。afterEach で元の fetch に戻す。
function fetchMock(): ReturnType<typeof vi.fn<typeof fetch>> {
  const mock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('QwenSubscriptionOAuthClient', () => {
  // 【補足】デバイスコード要求が正しい URL に POST され、フォーム形式（URLSearchParams）のボディに
  // client_id=qwen-code-cli と必要なスコープが入ること、expires_in（60 秒）から絶対時刻 expiresAt が
  // 計算されることを確認する。`fetch.mock.calls[0]!` の `!` は「undefined ではない」と型に断言する非 null アサーション。
  it('requests a device code with the CLI client id and scope', async () => {
    const fetch = fetchMock().mockResolvedValue(jsonResponse(devicePayload));
    const before = Date.now();

    const device = await new QwenSubscriptionOAuthClient().requestDeviceAuthorization();

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://auth.qwen.ai/api/oauth/device/code');
    expect(init?.method).toBe('POST');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('client_id')).toBe('qwen-code-cli');
    expect(body.get('scope')).toBe('model:invoke profile:read');
    expect(device.device_code).toBe('device-1');
    expect(device.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
  });

  // 【補足】1 回目は authorization_pending（まだ未承認）、2 回目で成功、という順に応答させ、
  // pending をエラーにせずポーリングを続けてトークンを得ること（fetch が 2 回呼ばれること）を確認する。
  // grant_type はデバイスコードグラントの標準 URN を使う。
  it('polls through authorization_pending before the token pair', async () => {
    const fetch = fetchMock()
      .mockResolvedValueOnce(
        jsonResponse({ error: 'authorization_pending' }, 400),
      )
      .mockResolvedValueOnce(jsonResponse(tokenPayload));

    const tokens = await new QwenSubscriptionOAuthClient().pollForToken({
      ...devicePayload,
      expiresAt: Date.now() + 60_000,
    });

    expect(tokens.access_token).toBe('access-1');
    expect(fetch).toHaveBeenCalledTimes(2);
    const body = new URLSearchParams(String(fetch.mock.calls[0]![1]?.body));
    expect(body.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
    expect(body.get('device_code')).toBe('device-1');
  });

  // 【補足】ユーザーが拒否（access_denied）した場合、例外 QwenSubscriptionOAuthError に
  // OAuth エラーコード・HTTP ステータス・説明文・Retry-After ヘッダー（7 秒 → 7000ms）・
  // 失敗した段階（stage: 'exchange'）がすべて保持されることを確認する。UI のエラー表示や再試行判断に使う。
  // `.catch((caught) => caught)` で reject された値を通常の値として受け取り、詳細に検証している。
  it('keeps OAuth code, status and Retry-After on denial', async () => {
    fetchMock().mockResolvedValueOnce(
      jsonResponse(
        { error: 'access_denied', error_description: 'User denied access' },
        400,
        { 'Retry-After': '7' },
      ),
    );

    const error = await new QwenSubscriptionOAuthClient()
      .pollForToken({ ...devicePayload, expiresAt: Date.now() + 60_000 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(QwenSubscriptionOAuthError);
    expect(error).toMatchObject({
      code: 'access_denied',
      status: 400,
      description: 'User denied access',
      retryAfterMs: 7000,
      stage: 'exchange',
    });
  });

  // 【補足】リフレッシュは grant_type=refresh_token で行う。
  // 「rotating」はリフレッシュのたびにリフレッシュトークン自体も新しくなる方式を指す（応答の値を保存し直す必要がある）。
  it('refreshes with the rotating grant', async () => {
    const fetch = fetchMock().mockResolvedValueOnce(jsonResponse(tokenPayload));

    const tokens = await new QwenSubscriptionOAuthClient().refreshToken(
      'refresh-1',
    );

    expect(tokens.refresh_token).toBe('refresh-1');
    const body = new URLSearchParams(String(fetch.mock.calls[0]![1]?.body));
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('refresh-1');
  });

  // 【補足】ユーザー情報取得は GET で Authorization: Bearer ヘッダーにアクセストークンを載せる。
  // member_type（会員種別、例: plus）は利用可能なモデルの判断などに使われる。
  it('sends the access token to userinfo', async () => {
    const fetch = fetchMock().mockResolvedValueOnce(
      jsonResponse({
        sub: 'user-1',
        name: 'Ada',
        email: 'ada@example.com',
        member_type: 'plus',
      }),
    );

    const info = await new QwenSubscriptionOAuthClient().getUserInfo(
      'access-1',
    );

    expect(info.member_type).toBe('plus');
    const init = fetch.mock.calls[0]![1];
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer access-1',
    );
  });

  // 【補足】ログアウト時のトークン失効（RFC 7009 の revoke）。応答ボディが空（null）でも
  // JSON 解析せずに成功扱いにすること、token_type_hint=refresh_token を送ることを確認する。
  it('revokes a token without parsing a body', async () => {
    const fetch = fetchMock().mockResolvedValueOnce(
      new Response(null, { status: 200 }),
    );

    await new QwenSubscriptionOAuthClient().revokeToken('refresh-1');

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://auth.qwen.ai/api/oauth/revoke');
    expect(init?.method).toBe('POST');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('token')).toBe('refresh-1');
    expect(body.get('token_type_hint')).toBe('refresh_token');
  });
});
