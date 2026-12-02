/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { bearerAuth, createMutationGate } from '../auth.js';
import { registerSubscriptionAuthRoutes } from './subscription-auth.js';

// 【補足】このファイルの役割: ./subscription-auth.ts の registerSubscriptionAuthRoutes() が登録する
// Qwen サブスクリプション（有料プラン）アカウントのサインイン／サインアウト用ルート `/auth/subscription/...`
// を検証するテスト。サインインは OAuth 2.0 デバイス認可フロー（Device Authorization Grant）で、
// クライアントは POST /flows でフローを開始し、GET /flows/:id をポーリングして認可 URL と結果を受け取る。
// - 実際の OAuth 処理（packages/core/src/qwen/subscription-session.ts の QwenSubscriptionSession）は
//   vi.mock で偽クラスに差し替え、isSignedIn / getUserInfo / signIn / signOut の挙動をテストごとに制御する。
// - 認証は本物の bearerAuth と createMutationGate（../auth.ts）を使い、デーモントークン必須・
//   変更系ルートの strict 保護が維持されていることも確認する。
// - 主な検証観点: 秘密情報（device_code、アクセストークン、バックエンドのエラー詳細）を応答に出さないこと、
//   フロー数の上限、中止・サインアウト・デーモン停止時の AbortSignal による後始末。

// 【補足】vi.mock のファクトリから参照するスパイを vi.hoisted() で先に作っておく（vi.mock は import より
// 前に巻き上げられるため、通常の const は参照できない）。偽クラスのフィールドにこれらを代入しているので、
// ルート内で `new QwenSubscriptionSession()` を何度生成しても同じスパイが呼ばれる。
const mocks = vi.hoisted(() => ({
  isSignedIn: vi.fn(),
  userInfo: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = mocks.isSignedIn;
    getUserInfo = mocks.userInfo;
    signIn = mocks.signIn;
    signOut = mocks.signOut;
  },
}));
const user = {
  sub: 'u',
  name: 'User',
  email: 'u@example.com',
  member_type: 'free',
};
// 【補足】dispose は registerSubscriptionAuthRoutes() が返す停止関数（デーモン停止時に呼ばれ、進行中の
// フローと問い合わせを中止する）。afterEach で必ず呼び、テスト間でフローが残らないようにする。
let dispose: (() => void) | undefined;
// 【補足】テスト用アプリを作る。トークン 'daemon' の Bearer 認証を全体に掛け、mutate は本物の
// createMutationGate をスパイで包んで、どのオプションで呼ばれたかを検証できるようにしている。
// get/post ヘルパーは正しい Authorization ヘッダーを付けたリクエストを送る。
// onSignedOut はサインアウト後に呼ばれるコールバック（本番では server.ts が各ワークスペースの接続を回復させる）。
function makeApp(onSignedOut?: () => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(bearerAuth('daemon'));
  const mutate = vi.fn(
    createMutationGate({ tokenConfigured: true, requireAuth: true }),
  );
  dispose = registerSubscriptionAuthRoutes(app, mutate, onSignedOut);
  const get = (path: string) =>
    request(app).get(path).set('Authorization', 'Bearer daemon');
  const post = (path: string) =>
    request(app).post(path).set('Authorization', 'Bearer daemon').send({});
  return { app, get, post, mutate };
}
const base = '/auth/subscription';
// 【補足】各テストの初期状態: 未サインイン、DEV 環境変数なし、OAuth の接続先を固定、ユーザー情報なし。
// signIn は既定で「永遠に完了しない Promise」を返し、フローが waiting のまま留まるようにする。
beforeEach(() => {
  vi.resetAllMocks();
  mocks.isSignedIn.mockReturnValue(false);
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  vi.stubEnv('QWEN_OAUTH_BASE_URL', 'https://auth.qwen.ai');
  mocks.userInfo.mockResolvedValue(null);
  mocks.signIn.mockImplementation(() => new Promise(() => {}));
});
afterEach(() => {
  dispose?.();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// 【補足】「process-global」は、これらのルートが特定のワークスペースではなくデーモンプロセス全体で
// 1 つの状態（アカウントのサインイン状態）を扱うことを示す。
describe('process-global Subscription routes', () => {
  // 【補足】GET /auth/subscription が、機能の有効性（enabled）とは独立に、現在のサインイン状態（signedIn）を
  // その都度問い合わせて返すことを検証する（キャッシュせず状態変化に追従すること）。
  it('reports account login independently of the subscription capability', async () => {
    const { get } = makeApp();
    expect((await get(base)).body).toMatchObject({
      enabled: true,
      signedIn: false,
    });
    mocks.isSignedIn.mockReturnValue(true);
    expect((await get(base)).body).toMatchObject({
      enabled: true,
      signedIn: true,
    });
    mocks.isSignedIn.mockReturnValue(false);
    expect((await get(base)).body.signedIn).toBe(false);
  });
  // 【補足】サインアウト（POST /revoke）時のワークスペース接続回復（onSignedOut）の呼び出し条件を検証する。
  // - 失敗なし: 204 を返し、回復処理を 1 回呼ぶ。
  // - 'revoke' 段階（サーバー側のトークン失効）で失敗: ローカルの資格情報削除は済んでいるので回復処理は呼ぶが、
  //   最終的に 502 を返し、errorStage: 'revoke' を通知する。
  // - 'cleanup' 段階（ローカルの後始末）で失敗: ローカル状態が確定していないので回復処理は呼ばずに 502。
  it.each([undefined, 'revoke', 'cleanup'] as const)(
    'recovers workspace connections only after local cleanup (%s)',
    async (stage) => {
      const recover = vi.fn().mockResolvedValue(undefined);
      if (stage)
        mocks.signOut.mockRejectedValue(
          new SubscriptionOAuthError(
            'network_error',
            undefined,
            undefined,
            undefined,
            stage,
          ),
        );
      const { post } = makeApp(recover);
      const result = await post(`${base}/revoke`);
      expect(result.status).toBe(stage ? 502 : 204);
      expect(recover).toHaveBeenCalledTimes(stage === 'cleanup' ? 0 : 1);
      if (stage === 'revoke') expect(result.body.errorStage).toBe('revoke');
    },
  );
  // 【補足】Authorization ヘッダーなしのリクエストは GET でも POST でも 401 になり、正しいトークンなら
  // フロー作成が 201 になることを検証する。さらに、変更系 4 ルート（フロー作成・削除、ユーザー情報取得、
  // サインアウト）すべてが mutate({ strict: true }) で保護されていることを確認する。
  it('keeps existing daemon authentication and strict write protection', async () => {
    const { app, post, mutate } = makeApp();
    expect((await request(app).get(base)).status).toBe(401);
    expect((await request(app).post(`${base}/flows`)).status).toBe(401);
    expect((await post(`${base}/flows`)).status).toBe(201);
    expect(mutate.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ strict: true }]),
    );
  });
  // 【補足】開発モード（DEV 環境変数）の値に関係なく、ログイン機能が有効で、本番のプラン案内 URL が
  // 返ることを検証する（DEV で接続先や機能が切り替わる回帰を防ぐ）。
  it.each([undefined, 'false', 'true'])(
    'enables login when DEV=%s',
    async (dev) => {
      vi.stubEnv('DEV', false);
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      const { get, post } = makeApp();
      expect((await get(base)).body).toEqual({
        enabled: true,
        signedIn: false,
        plansUrl:
          'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
      });
      expect((await post(`${base}/flows`)).status).toBe(201);
    },
  );
  // 【補足】OAuth 関連の環境変数（接続先 URL、クライアント ID、QWEN_HOME）が未設定でも、組み込みの
  // 既定値でログイン機能が有効になることを検証する。
  it('enables login without OAuth environment configuration', async () => {
    vi.stubEnv('QWEN_OAUTH_BASE_URL', undefined);
    vi.stubEnv('QWEN_OAUTH_CLIENT_ID', undefined);
    vi.stubEnv('QWEN_HOME', undefined);
    const { get, post } = makeApp();
    expect((await get(base)).body).toEqual({
      enabled: true,
      signedIn: false,
      plansUrl:
        'https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=desktop',
    });
    expect((await post(`${base}/flows`)).status).toBe(201);
  });
  // 【補足】paywallScene（どの製品からの利用か: cli / desktop / plugin）がプラン案内 URL と認可 URL の
  // クエリに反映されること、および OAuth の秘密値である device_code が応答に含まれないことを検証する
  // （device_code が漏れると第三者がトークンを取得できてしまうため）。
  it.each(['cli', 'desktop', 'plugin'])(
    'returns production links for %s and never exposes the device secret',
    async (scene) => {
      mocks.signIn.mockImplementation((onDevice) => {
        onDevice({
          user_code: 'ABCD-EFGH',
          device_code: 'secret',
          verification_uri_complete:
            'https://chat.qwen.ai/authorize?user_code=ABCD-EFGH',
        });
        return new Promise(() => {});
      });
      const { get, post } = makeApp();
      expect((await get(`${base}?paywallScene=${scene}`)).body).toEqual({
        enabled: true,
        signedIn: false,
        plansUrl: `https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=${scene}`,
      });
      const started = await post(`${base}/flows?paywallScene=${scene}`);
      const view = await get(`${base}/flows/${started.body.id}`);
      expect(view.body).toEqual({
        id: started.body.id,
        status: 'waiting',
        authorizationUrl: `https://chat.qwen.ai/authorize?user_code=ABCD-EFGH&client=${scene}&entry=qwen_code&paywallScene=${scene}`,
      });
      expect(JSON.stringify(view.body)).not.toContain('secret');
    },
  );
  // 【補足】サインイン成功時、フロー結果には公開してよいユーザー情報（sub/name/email/member_type）だけが
  // 含まれアクセストークンは除かれること、別の GUI が 2 つ目のフローを開始しても最初のフローの結果が
  // 上書きされずに残ることを検証する。結果は signIn の戻り値から作られ、getUserInfo は呼ばれない。
  it('redacts new authorization identity and preserves another GUI result', async () => {
    mocks.signIn.mockImplementation(async (onDevice) => {
      onDevice({ user_code: 'NEW-CODE' });
      return { ...user, access_token: 'secret' };
    });
    mocks.userInfo.mockResolvedValue(user);
    const { post, get } = makeApp();
    const first = await post(`${base}/flows?paywallScene=plugin`);
    await post(`${base}/flows`);
    expect((await get(`${base}/flows/${first.body.id}`)).body).toEqual({
      id: first.body.id,
      status: 'ready',
      authorizationUrl:
        'https://chat.qwen.ai/authorize?user_code=NEW-CODE&client=plugin&entry=qwen_code&paywallScene=plugin',
      userInfo: user,
    });
    expect(mocks.userInfo).not.toHaveBeenCalled();
    expect(mocks.signIn).toHaveBeenCalledTimes(2);
    expect((await post(`${base}/userinfo`)).body).toEqual(user);
  });
  // 【補足】既に保存済みの資格情報（どのプランでも）があっても、フロー開始時は保存情報を流用せず、
  // 必ず新しい認可（ユーザーによる承認）を求めることを検証する。認可完了までは waiting のまま、
  // 完了後に ready になる。getUserInfo や signOut は呼ばれず、signIn は 1 回だけ。
  it.each(['free', 'plus', 'pro'])(
    'requires a new grant even with saved %s credentials',
    async (member_type) => {
      mocks.userInfo.mockResolvedValue({ ...user, member_type });
      let finish!: (info: typeof user) => void;
      mocks.signIn.mockImplementation((onDevice) => {
        onDevice({ user_code: 'NEW-CODE' });
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      const { post, get } = makeApp();
      const started = await post(`${base}/flows`);
      const path = `${base}/flows/${started.body.id}`;
      expect((await get(path)).body).toEqual({
        id: started.body.id,
        status: 'waiting',
        authorizationUrl:
          'https://chat.qwen.ai/authorize?user_code=NEW-CODE&client=desktop&entry=qwen_code&paywallScene=desktop',
      });
      expect(mocks.userInfo).not.toHaveBeenCalled();
      expect(mocks.signOut).not.toHaveBeenCalled();
      finish({ ...user, member_type });
      expect((await get(path)).body).toMatchObject({
        status: 'ready',
        userInfo: { ...user, member_type },
      });
      expect(mocks.signIn).toHaveBeenCalledOnce();
    },
  );
  // 【補足】DELETE /flows/:id でフローを中止すると、signIn に渡された AbortSignal が中断され（ポーリング停止）、
  // その後で signIn が遅れて成功してもフローは復活せず 404 のままであることを検証する。
  // `mock.calls[0][1]` は 1 回目の呼び出しの第 2 引数（ここでは AbortSignal）。
  it('cancels polling and ignores a late successful result', async () => {
    let resolve!: (value: typeof user) => void;
    mocks.signIn.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { app, post, get } = makeApp();
    const started = await post(`${base}/flows`);
    const signal = mocks.signIn.mock.calls[0][1] as AbortSignal;
    expect(
      (
        await request(app)
          .delete(`${base}/flows/${started.body.id}`)
          .set('Authorization', 'Bearer daemon')
          .send({})
      ).status,
    ).toBe(204);
    expect(signal.aborted).toBe(true);
    resolve(user);
    expect((await get(`${base}/flows/${started.body.id}`)).status).toBe(404);
  });
  // 【補足】同時に保持できるフローは最大 8 個で、9 個目は 429 too_many_flows になることと、
  // デーモン停止（dispose）時にすべてのフローの AbortSignal が中断されることを検証する。
  it('bounds active flows and aborts them on daemon shutdown', async () => {
    const { post } = makeApp();
    for (let i = 0; i < 8; i++)
      expect((await post(`${base}/flows`)).status).toBe(201);
    expect((await post(`${base}/flows`)).status).toBe(429);
    dispose?.();
    for (const call of mocks.signIn.mock.calls)
      expect((call[1] as AbortSignal).aborted).toBe(true);
  });
  // 【補足】OAuth エラーの応答には安全な情報（コード・失敗段階・HTTP ステータス）だけを含め、
  // バックエンドの説明文（'secret' や HTML 本文）を含めないことを検証する。許可リストにあるコード
  // （access_denied）はそのまま、未知のコード（operation_failed）は authentication_failed に丸められる。
  // フロー経由（GET /flows/:id）と POST /userinfo の両方で確認している。
  it.each([
    [
      new SubscriptionOAuthError(
        'access_denied',
        400,
        'secret',
        undefined,
        'userinfo',
      ),
      'access_denied',
    ],
    [
      new SubscriptionOAuthError(
        'operation_failed',
        undefined,
        '<html>secret</html>',
        undefined,
        'userinfo',
      ),
      'authentication_failed',
    ],
  ])('returns a safe error only', async (error, code) => {
    mocks.userInfo.mockRejectedValue(error);
    mocks.signIn.mockRejectedValue(error);
    const { post, get } = makeApp();
    const started = await post(`${base}/flows`);
    expect((await get(`${base}/flows/${started.body.id}`)).body).toEqual({
      id: started.body.id,
      status: 'error',
      errorCode: code,
      errorStage: 'userinfo',
      ...(error instanceof SubscriptionOAuthError && error.status
        ? { errorStatus: error.status }
        : {}),
    });
    const failed = (await post(`${base}/userinfo`)).body;
    expect(failed).toMatchObject({ code, errorStage: 'userinfo' });
    expect(JSON.stringify(failed)).not.toContain('secret');
  });
  // 【補足】ユーザー情報の問い合わせ中にクライアント（GUI）が接続を切ると、getUserInfo に渡した
  // AbortSignal が中断されることを検証する。fetch に AbortController を渡して途中で abort() することで
  // 切断を再現するため、supertest ではなく実サーバー（createServer + listen）を起動している。
  it('aborts userinfo work when the requesting GUI disconnects', async () => {
    mocks.userInfo.mockImplementation(() => new Promise(() => {}));
    const { app } = makeApp();
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const abort = new AbortController();
    const pending = fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}${base}/userinfo`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer daemon' },
        signal: abort.signal,
      },
    ).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(mocks.userInfo).toHaveBeenCalledOnce());
      const signal = mocks.userInfo.mock.calls[0][0] as AbortSignal;
      abort.abort();
      await pending;
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    } finally {
      abort.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  // 【補足】サインアウト処理の進行中は、新しいフロー開始とユーザー情報問い合わせを 409 で拒否し、
  // getUserInfo を呼ばないことを検証する（サインアウト中に新たな資格情報が作られる競合を防ぐ）。
  it('prevents new authorization and identity work while signing out', async () => {
    let finish!: () => void;
    mocks.signOut.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { post } = makeApp();
    const pending = post(`${base}/revoke`).then((response) => response);
    await vi.waitFor(() => expect(mocks.signOut).toHaveBeenCalledOnce());
    try {
      expect((await post(`${base}/flows`)).status).toBe(409);
      expect((await post(`${base}/userinfo`)).status).toBe(409);
      expect(mocks.userInfo).not.toHaveBeenCalled();
    } finally {
      finish();
      expect((await pending).status).toBe(204);
    }
  });
  // 【補足】別の GUI のユーザー情報問い合わせが進行中にサインアウトが行われると、その問い合わせは中止され、
  // ハングせずに 409 session_changed で完了することを検証する。
  it('finishes another GUI identity request when sign-out cancels it', async () => {
    mocks.userInfo.mockImplementation(
      (signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        }),
    );
    const { post } = makeApp();
    const query = post(`${base}/userinfo`).then((response) => response);
    await vi.waitFor(() => expect(mocks.userInfo).toHaveBeenCalledOnce());
    expect((await post(`${base}/revoke`)).status).toBe(204);
    const result = await query;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'session_changed' });
  });
  // 【補足】サインアウトは進行中のフローを先に中止し（AbortSignal が中断される）、その後で共有の
  // signOut() を引数なし（＝中止済みのシグナルを渡さない）で呼ぶことを検証する。中止済みシグナルを
  // 渡すと失効処理自体が即座に中断されてしまうため。中止されたフローは 404 になる。
  it('sign-out cancels flows then invokes shared session revocation without cancelled signal', async () => {
    const { post, get } = makeApp();
    const started = await post(`${base}/flows`);
    const signal = mocks.signIn.mock.calls[0][1] as AbortSignal;
    expect((await post(`${base}/revoke`)).status).toBe(204);
    expect(signal.aborted).toBe(true);
    expect(mocks.signOut).toHaveBeenCalledWith();
    expect((await get(`${base}/flows/${started.body.id}`)).status).toBe(404);
  });
});

// 【補足】デバイスコードの有効期限（ここでは 15 分）はルート側ではなく OAuth クライアント側が管理する
// ことを検証する。偽タイマー（Date / setTimeout / clearTimeout のみ）で 10 分強進めても、ルートが独自の
// タイムアウトでフローを中止せず waiting のままであることを確認する。
it('lets the OAuth client own a grant longer than ten minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  mocks.signIn.mockImplementation((onDevice) => {
    onDevice({
      user_code: 'TEST',
      device_code: 'secret',
      verification_uri_complete: 'https://example.test/authorize',
      expiresAt: Date.now() + 900_000,
      expires_in: 900,
    });
    return new Promise(() => {});
  });
  const { post, get } = makeApp();
  const started = await post(`${base}/flows`);
  const signal = mocks.signIn.mock.calls[0][1] as AbortSignal;
  await vi.advanceTimersByTimeAsync(600_001);
  expect(signal.aborted).toBe(false);
  expect((await get(`${base}/flows/${started.body.id}`)).body.status).toBe(
    'waiting',
  );
});

// 【補足】レート制限（429）のような回復可能なエラーでは、再試行に必要なメタデータ（errorStatus、
// retryAfterMs）は応答に残しつつ、バックエンドの説明文（'synthetic-secret'）は隠すことを検証する。
it('preserves safe recovery metadata while hiding backend descriptions', async () => {
  mocks.signIn.mockRejectedValue(
    new SubscriptionOAuthError(
      'rate_limited',
      429,
      'synthetic-secret',
      60_000,
      'userinfo',
    ),
  );
  mocks.userInfo.mockRejectedValue(
    new SubscriptionOAuthError(
      'rate_limited',
      429,
      'synthetic-secret',
      60_000,
      'userinfo',
    ),
  );
  const { post, get } = makeApp();
  const started = await post(`${base}/flows`);
  expect((await get(`${base}/flows/${started.body.id}`)).body).toMatchObject({
    errorCode: 'rate_limited',
    errorStage: 'userinfo',
    errorStatus: 429,
    retryAfterMs: 60_000,
  });
  const failed = (await post(`${base}/userinfo`)).body;
  expect(failed).toEqual({
    code: 'rate_limited',
    errorStage: 'userinfo',
    errorStatus: 429,
    retryAfterMs: 60_000,
  });
  expect(JSON.stringify(failed)).not.toContain('synthetic-secret');
});
