/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subscription-oauth-client.ts の QwenSubscriptionOAuthClient（Qwen Subscription の
// OAuth 2.0 デバイス認可フロー = RFC 8628 のクライアント）のテスト。
// デバイス認可フローの流れ:
// 1. requestDeviceAuthorization(): CLI が「ユーザーコード」と「確認 URL」を取得し、ユーザーにブラウザで開いてもらう
// 2. pollForToken(): ユーザーがブラウザで承認するまで、指定間隔で token エンドポイントに問い合わせ続ける
// 3. refreshToken() / revokeToken() / getUserInfo(): 取得後のトークン更新・失効・ユーザー情報取得
// fetch をモックに差し替え、送信するリクエスト（URL・メソッド・フォーム本文）と、ポーリング間隔・
// バックオフ・期限切れ・中断（AbortSignal）の扱いを、偽のタイマー（vi.useFakeTimers）で時間を進めながら検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QwenSubscriptionOAuthClient,
  SubscriptionOAuthError,
  type SubscriptionDeviceAuthorization,
} from './subscription-oauth-client.js';

// 【補足】グローバルの fetch を差し替えるモック。vi.fn<typeof fetch>() で fetch と同じ型シグネチャを持たせている。
// device と tokens はサーバーが返す想定の応答（device_code は秘密値、interval は秒単位のポーリング間隔）。
const fetchMock = vi.fn<typeof fetch>();
const device = {
  device_code: 'device-secret',
  user_code: 'BCDF-GHJK',
  verification_uri: 'https://oauth.example.test/device',
  verification_uri_complete:
    'https://oauth.example.test/device?user_code=BCDF-GHJK',
  expires_in: 600,
  interval: 5,
};
const tokens = {
  access_token: 'access-one',
  refresh_token: 'refresh-one',
  token_type: 'Bearer',
  expires_in: 900,
  scope: 'model:invoke profile:read',
};
// 【補足】ヘルパー:
// - json(): JSON 本文の Response を作る
// - authorization(): requestDeviceAuthorization() の戻り値に相当する値（expiresAt = 現在から 600 秒後の絶対時刻）
// - bodyAt(i): i 回目の fetch 呼び出しで送られたフォーム本文（application/x-www-form-urlencoded）をオブジェクトに戻す
const json = (data: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(data), { status, headers });
const authorization = (): SubscriptionDeviceAuthorization => ({
  ...device,
  expiresAt: Date.now() + 600_000,
});
const bodyAt = (index: number) =>
  Object.fromEntries(
    new URLSearchParams(String(fetchMock.mock.calls[index][1]?.body)),
  );

// 【補足】偽タイマーを有効にし、現在時刻を固定する。setTimeout による待機を advanceTimersByTimeAsync で
// 瞬時に進められるので、「5 秒待ってから問い合わせる」といった時間依存の動作を待ち時間なしで検証できる。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-26T00:00:00Z'));
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('subscription OAuth protocol', () => {
  // 【補足】デバイス認可の開始要求: 正しい URL に POST し、フォーム本文はクライアント ID とスコープだけ
  // （PKCE の code_challenge などは送らない）。応答の expires_in（秒）は「受信時刻 + 秒数」の絶対時刻 expiresAt に
  // 変換して返す。相対時間のままだと、ポーリング開始が遅れたときに期限を誤って延長してしまうため。
  it('requests the new client and scopes without PKCE and records an absolute expiry', async () => {
    fetchMock.mockResolvedValue(json(device));
    const issuedAt = Date.now();
    const result =
      await new QwenSubscriptionOAuthClient().requestDeviceAuthorization();
    expect(result).toEqual({ ...device, expiresAt: issuedAt + 600_000 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://auth.qwen.ai/api/oauth/device/code',
    );
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    expect(bodyAt(0)).toEqual({
      client_id: 'qwen-code-cli',
      scope: 'model:invoke profile:read',
    });
  });

  // 【補足】旧来の環境変数 QWEN_OAUTH_CLIENT_ID が設定されていても無視し、登録済みのクライアント ID を使うこと。
  it('uses the registered client ID even when an old override is present', async () => {
    vi.stubEnv('QWEN_OAUTH_CLIENT_ID', 'test-client');
    fetchMock.mockResolvedValue(json(device));
    await new QwenSubscriptionOAuthClient().requestDeviceAuthorization();
    expect(bodyAt(0)['client_id']).toBe('qwen-code-cli');
  });

  // 【補足】ポーリングの基本動作: 最初の問い合わせはすぐではなく interval（5 秒）後。
  // 4,999ms 時点では未送信、5,000ms で 1 回目（authorization_pending = まだ承認されていない）、
  // さらに 5 秒後の 2 回目でトークンを受け取って完了する。送信内容はデバイスコードグラントの形式であること、
  // 戻り値に余計なフィールド（resource_url）が含まれないことも確認する。
  it('polls at the returned interval and exchanges after authorization', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ error: 'authorization_pending' }, 400),
    );
    fetchMock.mockResolvedValueOnce(json(tokens));
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toEqual(tokens);
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://auth.qwen.ai/api/oauth/token',
    );
    expect(bodyAt(1)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: 'qwen-code-cli',
      device_code: 'device-secret',
    });
    expect(await result).not.toHaveProperty('resource_url');
  });

  // 【補足】サーバーから slow_down（問い合わせが速すぎる）が返ったら、RFC 8628 の規定どおり間隔を 5 秒延ばす
  // （5 秒 → 10 秒）。その後に authorization_pending が返っても 5 秒に戻さず、延ばした 10 秒間隔を維持すること。
  it('increases slow_down by five seconds and keeps that interval after pending', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'slow_down' }, 400));
    fetchMock.mockResolvedValueOnce(
      json({ error: 'authorization_pending' }, 400),
    );
    fetchMock.mockResolvedValueOnce(json(tokens));
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(tokens);
  });

  // 【補足】ユーザーが拒否した（access_denied）、期限切れ（expired_token）、グラント不正、クライアント不正といった
  // 回復不能なエラーではポーリングを即座に止めて失敗し、その後時間を進めても再送しないこと。
  it.each([
    'access_denied',
    'expired_token',
    'invalid_grant',
    'invalid_client',
  ])('stops polling for %s', async (code) => {
    fetchMock.mockResolvedValue(json({ error: code }, 400));
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
    );
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await rejection).toMatchObject({
      code,
      status: 400,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】サーバーの一時障害（503）やネットワークエラーでは、認可をやり直さずにポーリングを続ける。
  // 待ち時間は指数バックオフで 2 倍（5 秒 → 10 秒）になるので、2 回目の問い合わせは開始から 15 秒後になる。
  it.each(['503', 'network'])(
    'backs off on %s and resumes without restarting authorization',
    async (failure) => {
      if (failure === '503') {
        fetchMock.mockResolvedValueOnce(
          json({ error: 'temporarily_unavailable' }, 503),
        );
      } else {
        fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      }
      fetchMock.mockResolvedValueOnce(json(tokens));
      const result = new QwenSubscriptionOAuthClient().pollForToken(
        authorization(),
      );
      await vi.advanceTimersByTimeAsync(14_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual(tokens);
    },
  );

  // 【補足】429（レート制限）で Retry-After ヘッダーがあれば、その時間だけ待ってから再送する。
  // Retry-After は「秒数」と「HTTP 日付」の 2 形式があり、どちらも 20 秒後を指すように用意している
  // （1 回目の問い合わせ時刻 00:00:05 + 20 秒 = 00:00:25）。開始から 25 秒後に 2 回目が送られる。
  it.each(['20', 'Mon, 26 Oct 2026 00:00:25 GMT'])(
    'respects Retry-After %s for rate limiting',
    async (retryAfter) => {
      fetchMock.mockResolvedValueOnce(
        json({ error: 'rate_limited' }, 429, { 'Retry-After': retryAfter }),
      );
      fetchMock.mockResolvedValueOnce(json(tokens));
      const result = new QwenSubscriptionOAuthClient().pollForToken(
        authorization(),
      );
      await vi.advanceTimersByTimeAsync(24_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual(tokens);
    },
  );

  // 【補足】待機中に呼び出し元が中断（abort）したら、AbortError で即座に終わり、それ以降は問い合わせないこと。
  // 例: ユーザーがログイン画面で Esc を押してキャンセルした場合。
  it('cancels during the interval without making another request', async () => {
    const controller = new AbortController();
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
      controller.signal,
    );
    const rejection = result.catch((error: unknown) => error);
    controller.abort();
    expect(await rejection).toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】問い合わせ（fetch）の実行中に中断した場合、その fetch にも中断シグナルが伝わること。
  // モックの fetch は中断されるまで終わらない Promise を返し、abort イベントで reject するように作っている。
  // 最後に fetch に渡された signal が aborted になっていることを確認する。
  it('propagates cancellation into an in-flight token request', async () => {
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener(
            'abort',
            () => reject(options!.signal!.reason),
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
      controller.signal,
    );
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    expect(await rejection).toMatchObject({
      name: 'AbortError',
    });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  // 【補足】slow_down で間隔が延びても、デバイスコードの有効期限（ここでは 12 秒後）は延びないこと。
  // 5 秒後に 1 回目（slow_down → 次は 10 秒後 = 15 秒時点）だが、その前の 12 秒時点で expired_token として終わる。
  it('expires at the original deadline even after slow_down', async () => {
    fetchMock.mockResolvedValue(json({ error: 'slow_down' }, 400));
    const auth = { ...authorization(), expiresAt: Date.now() + 12_000 };
    const result = new QwenSubscriptionOAuthClient().pollForToken(auth);
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await rejection).toMatchObject({
      code: 'expired_token',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】認可開始から有効期限（600 秒）が過ぎた後にポーリングを始めた場合、期限を数え直さずに
  // 1 度も問い合わせずに expired_token で失敗すること（expiresAt が絶対時刻であることの効果）。
  it('does not restart the lifetime when polling begins late', async () => {
    const auth = authorization();
    await vi.advanceTimersByTimeAsync(600_000);
    await expect(
      new QwenSubscriptionOAuthClient().pollForToken(auth),
    ).rejects.toMatchObject({ code: 'expired_token' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】問い合わせの実行中に有効期限が来た場合、その fetch も中断され、結果は expired_token になること。
  it('aborts an in-flight request at device expiry', async () => {
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener(
            'abort',
            () => reject(options!.signal!.reason),
            { once: true },
          );
        }),
    );
    const result = new QwenSubscriptionOAuthClient().pollForToken({
      ...authorization(),
      expiresAt: Date.now() + 12_000,
    });
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await rejection).toMatchObject({ code: 'expired_token' });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  // 【補足】Retry-After が有効期限より長い場合、期限前に「待ちきれずに」早めに問い合わせることはせず、
  // 期限到達時に expired_token で終わること（問い合わせは最初の 1 回だけ）。
  it('does not poll early when Retry-After exceeds the device lifetime', async () => {
    fetchMock.mockResolvedValue(
      json({ error: 'rate_limited' }, 429, { 'Retry-After': '999999999' }),
    );
    const result = new QwenSubscriptionOAuthClient().pollForToken(
      authorization(),
    );
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await rejection).toMatchObject({ code: 'expired_token' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】デバイス認可の応答が不正（interval が 0）なら invalid_response で失敗する。
  // interval 0 を受け入れると待ち時間なしの連続問い合わせ（実質的な攻撃）になってしまうため、スキーマで弾く。
  it('rejects a malformed device response before polling', async () => {
    fetchMock.mockResolvedValue(json({ ...device, interval: 0 }));
    await expect(
      new QwenSubscriptionOAuthClient().requestDeviceAuthorization(),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  // 【補足】リフレッシュトークンのローテーション: 更新のたびにサーバーが新しいリフレッシュトークンを返すので、
  // 次の更新や失効（revoke）には必ず「最新の」トークンを使う必要がある。
  // refresh-one → refresh-two → refresh-three と順に使われ、最後に refresh-three を revoke エンドポイントへ
  // token_type_hint 付きで送ることを確認する。
  it('returns rotated refresh tokens for subsequent refresh and revoke', async () => {
    const client = new QwenSubscriptionOAuthClient();
    fetchMock.mockResolvedValueOnce(
      json({ ...tokens, refresh_token: 'refresh-two' }),
    );
    fetchMock.mockResolvedValueOnce(
      json({ ...tokens, refresh_token: 'refresh-three' }),
    );
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const first = await client.refreshToken('refresh-one');
    const second = await client.refreshToken(first.refresh_token);
    await client.revokeToken(second.refresh_token);
    expect(bodyAt(0)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'qwen-code-cli',
      refresh_token: 'refresh-one',
    });
    expect(bodyAt(1)['refresh_token']).toBe('refresh-two');
    expect(bodyAt(2)).toEqual({
      client_id: 'qwen-code-cli',
      token: 'refresh-three',
      token_type_hint: 'refresh_token',
    });
    expect(fetchMock.mock.calls[2][0]).toBe(
      'https://auth.qwen.ai/api/oauth/revoke',
    );
  });

  // 【補足】リフレッシュ失敗時、サーバーが返したエラーコード（invalid_grant など）・ステータス・説明文を
  // 区別できる形で保持すること。呼び出し側は invalid_grant なら「再ログインが必要」と判断する。
  it.each(['invalid_grant', 'invalid_scope', 'invalid_client'])(
    'preserves the refresh error distinction: %s',
    async (code) => {
      fetchMock.mockResolvedValue(
        json({ error: code, error_description: 'Rejected' }, 400),
      );
      await expect(
        new QwenSubscriptionOAuthClient().refreshToken('refresh-one'),
      ).rejects.toMatchObject({ code, status: 400, description: 'Rejected' });
    },
  );

  // 【補足】ユーザー情報（ID・名前・メール・会員種別）を、アクセストークンを Bearer ヘッダーに付けた GET で取得する。
  // スキーマに無いフィールド（profile_image_url）は戻り値に含めない。
  it('loads identity and membership using the device access token', async () => {
    const identity = {
      sub: 'user-1',
      name: 'User',
      email: 'user@example.com',
      member_type: 'free',
    };
    fetchMock.mockResolvedValue(json(identity));
    const result = await new QwenSubscriptionOAuthClient().getUserInfo(
      'access-one',
    );
    expect(result).toEqual(identity);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://auth.qwen.ai/api/oauth/userinfo',
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      headers: { Authorization: 'Bearer access-one' },
    });
    expect(result).not.toHaveProperty('profile_image_url');
  });

  // 【補足】JSON でないエラー応答（HTML）の本文をエラーメッセージに含めないこと（上流サーバーの内部情報を表示しない）。
  it('does not expose HTML error responses', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html>private upstream information</html>', {
        status: 405,
      }),
    );
    await expect(
      new QwenSubscriptionOAuthClient().requestDeviceAuthorization(),
    ).rejects.toMatchObject({ message: 'invalid_response', status: 405 });
  });

  // 【補足】更新の応答に refresh_token が含まれていない場合は失敗にする。古いリフレッシュトークンを使い回すと、
  // ローテーション済みで既に無効になっている可能性があり、次回の更新で突然ログアウトしてしまうため。
  it('rejects incomplete token responses instead of retaining an old refresh token', async () => {
    fetchMock.mockResolvedValue(
      json({ access_token: 'access-two', expires_in: 900 }),
    );
    await expect(
      new QwenSubscriptionOAuthClient().refreshToken('refresh-one'),
    ).rejects.toBeInstanceOf(SubscriptionOAuthError);
  });

  // 【補足】リフレッシュ要求は 30 秒でタイムアウト（request_timeout）するが、自動で再送はしないこと。
  // サーバー側では既にリフレッシュトークンが消費（ローテーション）されている可能性があり、
  // 同じトークンで再送すると invalid_grant となってセッションを失いかねないため。
  it('times out requests without retrying a potentially consumed refresh token', async () => {
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener(
            'abort',
            () => reject(options!.signal!.reason),
            { once: true },
          );
        }),
    );
    const result = new QwenSubscriptionOAuthClient().refreshToken(
      'refresh-one',
    );
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await rejection).toMatchObject({
      code: 'request_timeout',
      stage: 'refresh',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// 【補足】期限切れの判定は、時計（Date.now）ではなくポーリング用のタイムアウトシグナルが発火したかで行うこと。
// タイマーの発火と Date.now() の値は厳密には一致しない（ここでは Date.now を期限の 1ms 前に固定）ため、
// 時計だけで判定すると、期限切れなのに別のエラーとして扱ってしまう恐れがある。
it('classifies the polling deadline by its own abort signal even if the clock is just before expiry', async () => {
  const expiresAt = Date.now() + 1000;
  const result = new QwenSubscriptionOAuthClient().pollForToken({
    ...authorization(),
    expiresAt,
  });
  const rejection = result.catch((error: unknown) => error);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 1);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(await rejection).toMatchObject({
      code: 'expired_token',
      stage: 'exchange',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
