/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割:
// DaemonClient（src/daemon/DaemonClient.ts）のサブスクリプション認証（Qwen の有料プラン
// ログイン）関連 API が、デーモンの正しい HTTP ルート・メソッド・認証ヘッダーで
// リクエストを送るかを検証する。実ネットワークは使わず、fetch をモックに差し替えて
// 送信内容（URL、メソッド、ヘッダー、ボディ、AbortSignal）を記録・検査する。
import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

const baseUrl = 'http://127.0.0.1:3131';
// 【補足】指定ステータス・ボディを返すモック fetch を注入した DaemonClient を作るヘルパー。
// 204 の場合はボディ無しの Response を返す（HTTP 仕様上 204 はボディを持てないため）。
// subscriptionPaywallScene は課金画面をどこ（cli / desktop / plugin）で出すかの指定で、
// 指定時はクエリ文字列 `?paywallScene=...` として送られる。
function clientWith(
  status = 200,
  body: unknown = {},
  subscriptionPaywallScene?: 'cli' | 'desktop' | 'plugin',
) {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () =>
        new Response(status === 204 ? null : JSON.stringify(body), { status }),
    );
  return {
    client: new DaemonClient({
      baseUrl,
      token: 'daemon-token',
      fetch,
      subscriptionPaywallScene,
    }),
    fetch,
  };
}
describe('Subscription transport', () => {
  // 【補足】サブスクリプション系のルートはワークスペースに依存しない「プロセス全体（process-global）」の
  // ルート（/auth/subscription...）であり、すべてデーモンのトークン（Bearer）付きで送られることを確認する。
  // flowId の '/' は URL エンコード（%2F）されること、paywallScene は設定取得とログイン開始にだけ付くことも検証する。
  it.each([undefined, 'plugin'] as const)(
    'uses process-global routes and daemon credentials with paywall scene %s',
    async (scene) => {
      const { client, fetch } = clientWith(200, {}, scene);
      const query = scene ? '?paywallScene=plugin' : '';
      await client.getSubscriptionConfig();
      await client.startSubscriptionLogin();
      await client.getSubscriptionLogin('flow/id');
      fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await client.cancelSubscriptionLogin('flow/id');
      await client.getSubscriptionUserInfo();
      await client.signOutSubscription();
      expect(
        fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET']),
      ).toEqual([
        [`${baseUrl}/auth/subscription${query}`, 'GET'],
        [`${baseUrl}/auth/subscription/flows${query}`, 'POST'],
        [`${baseUrl}/auth/subscription/flows/flow%2Fid`, 'GET'],
        [`${baseUrl}/auth/subscription/flows/flow%2Fid`, 'DELETE'],
        [`${baseUrl}/auth/subscription/userinfo`, 'POST'],
        [`${baseUrl}/auth/subscription/revoke`, 'POST'],
      ]);
      for (const [, init] of fetch.mock.calls)
        expect(new Headers(init?.headers).get('Authorization')).toBe(
          'Bearer daemon-token',
        );
    },
  );
  // 【補足】バックエンドのエラーコード（invalid_grant など）が、標準のエラーオブジェクトの body に
  // そのまま保持され、呼び出し側がエラー種別で分岐できることを確認する。
  it('preserves safe backend error codes in the standard error body', async () => {
    const { client } = clientWith(502, { code: 'invalid_grant' });
    await expect(client.getSubscriptionUserInfo()).rejects.toMatchObject({
      status: 502,
      body: { code: 'invalid_grant' },
    });
  });
  // 【補足】既に消えたログインフローのキャンセル（404）は、目的が達成済みなので成功扱いとする（冪等性）。
  it('treats cancellation of an already removed flow as successful', async () => {
    const { client } = clientWith(404);
    await expect(
      client.cancelSubscriptionLogin('gone'),
    ).resolves.toBeUndefined();
  });
  // 【補足】呼び出し側が渡した AbortSignal が fetch まで伝わり、abort() で実リクエストも
  // 中断されることを確認する（AbortController は Java の Future.cancel に近い中断の仕組み）。
  it('propagates cancellation to read requests', async () => {
    const { client, fetch } = clientWith();
    const controller = new AbortController();
    await client.getSubscriptionConfig({ signal: controller.signal });
    await client.getSubscriptionLogin('f', { signal: controller.signal });
    await client.getSubscriptionUserInfo({ signal: controller.signal });
    const signals = fetch.mock.calls.map(([, init]) => init?.signal);
    controller.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });
  // 【補足】サブスクリプションの有効化はワークスペース単位のルート
  // （/workspaces/<id>/auth/subscription）に POST され、settingsScope がボディで渡ることを確認する。
  // runtimeSync.status が 'deferred' の場合はランタイムへの反映が後回しになったことを示す。
  it('activates the explicit workspace with daemon credentials and cancellation', async () => {
    const { client, fetch } = clientWith(200, {
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'deferred' },
    });
    const controller = new AbortController();
    const result = await client
      .workspaceById('secondary')
      .activateSubscription({
        signal: controller.signal,
        settingsScope: 'user',
      });
    expect(result.runtimeSync.status).toBe('deferred');
    expect(fetch.mock.calls[0][0]).toBe(
      `${baseUrl}/workspaces/secondary/auth/subscription`,
    );
    const init = fetch.mock.calls[0][1];
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ settingsScope: 'user' });
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer daemon-token',
    );
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
  });
  // 【補足】既定モデル取得は通常は空ボディ {} で送られ、呼び出し側が明示したときだけ
  // settingsScope: 'provider' が付くことを確認する（勝手に設定を書き換えないため）。
  it('requests provider settings scope only when standalone activation opts in', async () => {
    const { client, fetch } = clientWith(200, { modelId: 'qwen3.8-max' });
    await client.getSubscriptionDefaultModel();
    fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          modelId: 'qwen3.8-max',
          runtimeSync: { status: 'failed' },
        }),
      ),
    );
    const result = await client.getSubscriptionDefaultModel({
      settingsScope: 'provider',
    });
    expect(result.runtimeSync?.status).toBe('failed');
    expect(
      fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([{}, { settingsScope: 'provider' }]);
  });

  // 【補足】実行中セッションのモデル切替で persistDefault: false を指定すると、
  // _meta の 'qwen.session.modelPersistDefault' として送られ、既定モデル設定を保存し直さない。
  it('can switch a live session without saving defaults again', async () => {
    const { client, fetch } = clientWith(200, {});
    const modelId = 'qwen3.8-max(qwen-subscription)';
    await client.setSessionModel('session', modelId);
    await client.setSessionModel('session', modelId, undefined, {
      persistDefault: false,
    });
    expect(
      fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
    ).toEqual([
      { modelId },
      { modelId, _meta: { 'qwen.session.modelPersistDefault': false } },
    ]);
  });
});
