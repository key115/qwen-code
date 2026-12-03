/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subscription-session.ts の QwenSubscriptionSession（Qwen Subscription のログイン状態を
// 管理するクラス）のテスト。資格情報は一時ディレクトリ（QWEN_HOME を差し替え）内の
// subscription_credentials.json に実際に読み書きし、OAuth の HTTP 通信（QwenSubscriptionOAuthClient）と
// モデル一覧 API の fetch だけをモックにする。
// このクラスはインスタンスに状態を持たず、ファイルが唯一の正（複数の CLI プロセスで共有される）なので、
// テストでは「別インスタンス = 別プロセス」に見立てて、次のような並行動作の安全性を重点的に検証する:
// - サインイン中に別プロセスがサインアウト／再サインインした場合に古い結果を書き戻さない（session_changed）
// - 同時のトークン更新を 1 回にまとめる（リフレッシュトークンのローテーションで二重更新すると失効するため）
// - 一時的な失敗では資格情報を消さず、回復不能な失敗（invalid_grant）でだけ消す
// - レート制限の待ち時間をプロセス間で共有する
// - モデル一覧キャッシュを別アカウントの結果で汚さない
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QwenSubscriptionSession } from './subscription-session.js';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';
import {
  readCachedSubscriptionCatalog,
  selectSubscriptionModel,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from './subscription-models.js';

// 【補足】モックの意図:
// - utils/fetch.js の fetchWithPolicy: モデル一覧 API（/models）の通信を modelFetch に差し替える
// - node:fs/promises の rm: 本物の動作のまま、特定のテストでだけ失敗させられるよう vi.fn で包む
// - QwenSubscriptionOAuthClient: コンストラクターから共有の client オブジェクトを返すクラスに置き換える
//   （JS ではコンストラクターがオブジェクトを return すると new の結果がそれになる）。
//   SubscriptionOAuthError など他のエクスポートは本物を使う。
const modelFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/fetch.js', () => ({ fetchWithPolicy: modelFetch }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const client = vi.hoisted(() => ({
  requestDeviceAuthorization: vi.fn(),
  pollForToken: vi.fn(),
  refreshToken: vi.fn(),
  revokeToken: vi.fn(),
  getUserInfo: vi.fn(),
}));
vi.mock('./subscription-oauth-client.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./subscription-oauth-client.js')>();
  return {
    ...actual,
    QwenSubscriptionOAuthClient: class {
      constructor() {
        return client;
      }
    },
  };
});

// 【補足】テストデータ: ユーザー情報、最初に取得するトークン（tokens）、更新後のトークン（rotated。アクセストークンと
// リフレッシュトークンの両方が新しくなる = ローテーション）、デバイス認可の応答（device）。
const user = {
  sub: 'user-one',
  name: 'User',
  email: 'user@example.test',
  member_type: 'free',
};
const tokens = {
  access_token: 'synthetic-access-one',
  refresh_token: 'synthetic-refresh-one',
  token_type: 'Bearer',
  expires_in: 900,
  scope: 'model:invoke profile:read',
};
const rotated = {
  ...tokens,
  access_token: 'synthetic-access-two',
  refresh_token: 'synthetic-refresh-two',
};
const device = {
  device_code: 'synthetic-device',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://oauth.example.test/device',
  verification_uri_complete:
    'https://oauth.example.test/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
  expiresAt: Date.now() + 600_000,
};
let directory: string;
let file: string;

// 【補足】各テストの前に一時ディレクトリを作り、QWEN_HOME をそこに向ける（実際のホームの資格情報を汚さないため）。
// OAuth クライアントのモックは既定で「すべて成功」する応答を返すように設定する。
beforeEach(async () => {
  vi.clearAllMocks();
  modelFetch.mockReset();
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'subscription-session-'));
  file = path.join(directory, 'subscription_credentials.json');
  vi.stubEnv('QWEN_HOME', directory);
  client.requestDeviceAuthorization.mockResolvedValue(device);
  client.pollForToken.mockResolvedValue(tokens);
  client.getUserInfo.mockResolvedValue(user);
  client.refreshToken.mockResolvedValue(rotated);
  client.revokeToken.mockResolvedValue(undefined);
});

// 【補足】fetchWithPolicy が返す形（kind / status / body の Buffer）で、モデル一覧 API の応答を作るヘルパー。
function modelResponse(ids: string[], status = 200) {
  return {
    kind: 'response',
    status,
    body: Buffer.from(JSON.stringify({ data: ids.map((id) => ({ id })) })),
  };
}

// 【補足】ログイン判定（isSignedIn）は資格情報ファイルの有無で決まり、アクセストークンの期限切れ（expire()）では
// ログアウト扱いにならないこと（リフレッシュで回復できるため）。リフレッシュが invalid_grant で失敗して
// 初めて資格情報が消え、未ログインになる。
it('checks persisted login independently of the selected provider and model cache', async () => {
  const session = new QwenSubscriptionSession();
  expect(session.isSignedIn()).toBe(false);
  await session.signIn(() => {});
  expect(session.isSignedIn()).toBe(true);
  await expire();
  expect(session.isSignedIn()).toBe(true);
  client.refreshToken.mockRejectedValue(
    new SubscriptionOAuthError('invalid_grant'),
  );
  await expect(session.getAccessToken()).rejects.toThrow();
  expect(session.isSignedIn()).toBe(false);
});

// 【補足】getIdentity() はログインの「世代 ID」（revision）を返す。トークン更新では変わらず、再サインインで新しい値に、
// サインアウトで undefined になること。UI はこの値の変化で「別アカウントに切り替わった」ことを検知する。
it('keeps the login identity across token refresh and replaces it on sign-in', async () => {
  const session = new QwenSubscriptionSession();
  expect(session.getIdentity()).toBeUndefined();
  await session.signIn(() => {});
  const identity = session.getIdentity();
  expect(identity).toEqual(expect.any(String));
  await expire();
  await session.getAccessToken();
  expect(session.getIdentity()).toBe(identity);
  await session.signIn(() => {});
  expect(session.getIdentity()).not.toBe(identity);
  await session.signOut();
  expect(session.getIdentity()).toBeUndefined();
});

// 【補足】onChange() で資格情報ファイルの変更を監視し、別インスタンス（別プロセス相当）のサインイン／サインアウトで
// リスナーが呼ばれること。fs.watchFile はポーリングで変更を検知するので vi.waitFor で最大 2 秒待つ。
// リスナーの第 1 引数は新しい stat（nlink: 1 = ファイルが存在する）。
it('notifies observers when credentials are created or removed by another session', async () => {
  const session = new QwenSubscriptionSession();
  const changed = vi.fn();
  const unsubscribe = session.onChange(changed);
  try {
    await new QwenSubscriptionSession().signIn(() => {});
    await vi.waitFor(
      () =>
        expect(changed).toHaveBeenCalledWith(
          expect.objectContaining({ nlink: 1 }),
          expect.anything(),
        ),
      {
        timeout: 2000,
      },
    );
    expect(session.isSignedIn()).toBe(true);
    changed.mockClear();
    await new QwenSubscriptionSession().signOut();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
      timeout: 2000,
    });
    expect(session.isSignedIn()).toBe(false);
  } finally {
    unsubscribe();
  }
});

// 【補足】ファイル内の clientId が現在の OAuth 設定と違う（別環境で取得した資格情報）場合は、未ログインとして扱うこと。
it('does not treat credentials for another OAuth environment as signed in', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(
    file,
    JSON.stringify({ ...credentials, clientId: 'another-client' }),
  );
  expect(session.isSignedIn()).toBe(false);
});

// 【補足】モデル一覧: サーバーが返したモデルをすべて（未知のモデル名も含めて）返し、ファイルにキャッシュする。
// 通信はリダイレクト禁止（maxRedirects: 0。トークンを他ホストへ送らない）・5 秒タイムアウト。
// キャッシュはトークン更新後も残り、サインアウトで消えること。
it('loads every served model, persists the account cache and preserves it across token refresh', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const ids = ['qwen3.8-max', 'qwen3.7-flash', 'future-model'];
  modelFetch.mockResolvedValue(modelResponse(ids));
  expect(await session.getModels()).toEqual({ models: ids, cached: false });
  expect(readCachedSubscriptionCatalog().models).toEqual(ids);
  expect(modelFetch).toHaveBeenCalledWith(
    expect.stringMatching(/\/models$/),
    expect.objectContaining({ maxRedirects: 0, timeoutMs: 5000 }),
  );
  await expire();
  await session.getAccessToken();
  expect(readCachedSubscriptionCatalog().models).toEqual(ids);
  await session.signOut();
  expect(readCachedSubscriptionCatalog().models).toEqual([]);
});

// 【補足】一度取得した後は、通信エラーや空の一覧が返っても前回のキャッシュを返す（cached: true）。
// こうした一時的な失敗でログイン情報が消えないことも getUserInfo() で確認する。
it('retains credentials and the last catalog after network errors and empty responses', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  modelFetch.mockRejectedValue(new Error('network failure'));
  expect(await session.getModels()).toEqual({
    models: ['served'],
    cached: true,
  });
  modelFetch.mockResolvedValue(modelResponse([]));
  expect(await session.getModels()).toEqual({
    models: ['served'],
    cached: true,
  });
  expect(await session.getUserInfo()).toEqual(user);
});

// 【補足】モデルごとの付加情報（入力形式 input_modalities、コンテキスト長 context_window_tokens）をフィールド単位で検証する:
// - ID の前後の空白は取り除き、重複 ID は最初のものを採用
// - input_modalities は配列のときだけ採用し、'text' 以外を modalities のフラグ（image/video/audio/pdf）に変換
// - context_window_tokens は数値のときだけ採用（文字列 "1000000" は無視）
// - 付加情報が無いモデル（legacy）は一覧には入るが modelMetadata には入らない
// その後: 503 ならキャッシュ（付加情報込み）を返し、付加情報なしの一覧で成功したらキャッシュの付加情報も消える。
it('validates optional metadata per field and replaces or reuses it with the model list', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue({
    kind: 'response',
    status: 200,
    body: Buffer.from(
      JSON.stringify({
        data: [
          {
            id: ' qwen3.8-max ',
            input_modalities: ['text'],
            context_window_tokens: 262144,
          },
          { id: 'qwen3.8-max', input_modalities: ['text', 'video'] },
          {
            id: 'vision',
            input_modalities: ['text', 'image', 'video', 'audio', 'pdf'],
            context_window_tokens: '1000000',
          },
          {
            id: 'window-only',
            input_modalities: 'text',
            context_window_tokens: 1000000,
          },
          { id: 'legacy' },
        ],
      }),
    ),
  });

  const catalog = {
    models: ['qwen3.8-max', 'vision', 'window-only', 'legacy'],
    modelMetadata: [
      { id: 'qwen3.8-max', modalities: {}, contextWindowSize: 262144 },
      {
        id: 'vision',
        modalities: { image: true, video: true, audio: true, pdf: true },
      },
      { id: 'window-only', contextWindowSize: 1000000 },
    ],
  };
  expect(await session.getModels()).toEqual({ ...catalog, cached: false });
  expect(readCachedSubscriptionCatalog()).toEqual(catalog);

  modelFetch.mockResolvedValue(modelResponse([], 503));
  expect(await session.getModels()).toEqual({ ...catalog, cached: true });

  modelFetch.mockResolvedValue(modelResponse(catalog.models));
  expect(await session.getModels()).toEqual({
    models: catalog.models,
    cached: false,
  });
  expect(readCachedSubscriptionCatalog().modelMetadata).toBeUndefined();

  await session.signOut();
  expect(readCachedSubscriptionCatalog()).toEqual({ models: [] });
});

// 【補足】モデル一覧が 401 を返したら、トークンを 1 回更新して再試行し、それでも 401 なら（キャッシュで誤魔化さず）
// invalid_token エラーにすること。認証の問題を隠すとユーザーが再ログインの必要に気付けないため。
// 送信ヘッダー（Accept・Bearer トークン・バージョン入りの User-Agent）が 1 回目と 2 回目で正しく変わることも確認する。
it('does not hide a repeated unauthorized response behind the cached catalog', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  modelFetch.mockReset().mockResolvedValue(modelResponse([], 401));
  await expect(
    session.getModels(undefined, '0.0.0-test'),
  ).rejects.toMatchObject({
    code: 'invalid_token',
    status: 401,
  });
  expect(client.refreshToken).toHaveBeenCalledOnce();
  expect(modelFetch.mock.calls.map(([, options]) => options.headers)).toEqual(
    [tokens.access_token, rotated.access_token].map((token) => ({
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': `QwenCode/0.0.0-test (${process.platform}; ${process.arch})`,
    })),
  );
  expect(readCachedSubscriptionCatalog().models).toEqual(['served']);
});

// 【補足】サーバーが 403（このアカウントはモデル一覧にアクセスできない）を返した場合、キャッシュの有無に
// かかわらず、そのエラー（説明文つき）をそのまま返すこと。キャッシュ自体は消さない。
it.each([false, true])(
  'preserves a backend model permission error (cached catalog: %s)',
  async (cached) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (cached) {
      modelFetch.mockResolvedValue(modelResponse(['served']));
      await session.getModels();
    }
    modelFetch.mockResolvedValue({
      kind: 'response',
      status: 403,
      body: Buffer.from(
        JSON.stringify({
          error: 'access_denied',
          error_description: 'Your account cannot access this model catalog.',
        }),
      ),
    });
    await expect(session.getModels()).rejects.toMatchObject({
      code: 'request_failed',
      status: 403,
      description: 'Your account cannot access this model catalog.',
    });
    expect(readCachedSubscriptionCatalog().models).toEqual(
      cached ? ['served'] : [],
    );
  },
);

// 【補足】401 → トークン更新を試みたが、更新サービス自体が 503 で失敗した場合も、キャッシュで隠さずに
// その更新エラー（stage: refresh）を返すこと。
it('does not hide a refresh service failure behind the cached catalog', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['served']));
  await session.getModels();
  modelFetch.mockResolvedValue(modelResponse([], 401));
  client.refreshToken.mockRejectedValue(
    new SubscriptionOAuthError(
      'service_unavailable',
      503,
      'Refresh service temporarily unavailable.',
      undefined,
      'refresh',
    ),
  );
  await expect(session.getModels()).rejects.toMatchObject({
    code: 'service_unavailable',
    stage: 'refresh',
    status: 503,
  });
  expect(readCachedSubscriptionCatalog().models).toEqual(['served']);
});

// 【補足】キャッシュが無い状態で、空の一覧または通信失敗だった場合は「モデル一覧を取得できない」という
// 一般的なエラー（SubscriptionOAuthError ではない = 認証の問題ではない）を返す。
// 勝手に既定のモデル名を作り出さず、ログイン状態も保つこと。
it.each(['empty response', 'network failure'])(
  'reports %s as an unavailable catalog without clearing login or inventing models',
  async (failure) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (failure === 'network failure')
      modelFetch.mockRejectedValue(new TypeError('fetch failed'));
    else modelFetch.mockResolvedValue(modelResponse([]));
    const error = await session.getModels().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SubscriptionOAuthError);
    expect(error).toMatchObject({ message: SUBSCRIPTION_MODELS_UNAVAILABLE });
    expect(readCachedSubscriptionCatalog().models).toEqual([]);
    expect(await session.getUserInfo()).toEqual(user);
  },
);

// 【補足】モデル一覧の取得中にサインアウト → 再サインインが行われた場合、遅れて届いた古いアカウントの一覧を
// キャッシュに書き込まず session_changed で失敗すること。別アカウントのモデル一覧が混ざるのを防ぐ。
// modelFetch を resolve を外から呼べる Promise にして、応答のタイミングをテストから制御している。
it('does not commit a late catalog after logout or a new login', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  let resolve!: (value: ReturnType<typeof modelResponse>) => void;
  modelFetch.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = session.getModels();
  const outcome = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(modelFetch).toHaveBeenCalled());
  await session.signOut();
  await session.signIn(() => {});
  resolve(modelResponse(['old-account-model']));
  expect(await outcome).toMatchObject({ code: 'session_changed' });
  expect(readCachedSubscriptionCatalog().models).toEqual([]);
});

// 【補足】再認証（別アカウントでのサインイン）の進行中に、古いトークンで始めたモデル一覧取得が終わった場合:
// 1. サインインのポーリング中は、まだ古いログインが有効（identity・アクセストークン・キャッシュはそのまま）
// 2. 新しいアカウントでのサインインが完了すると identity が変わる
// 3. その後に古いトークンでの一覧取得が成功しても失敗しても、結果は session_changed になり、キャッシュは空になる
// ポーリングが数分かかる間も既存のログインで作業を続けられ、かつ完了後に古い情報が残らないことの確認。
it.each(['response', 'network failure'])(
  'rejects an old account catalog %s requested before reauthorization',
  async (outcome) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    const identity = session.getIdentity();
    modelFetch.mockResolvedValueOnce(modelResponse(['old-account-model']));
    await session.getModels();
    modelFetch.mockClear();
    let finishAuthorization!: (value: typeof rotated) => void;
    client.pollForToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAuthorization = resolve;
        }),
    );
    client.getUserInfo.mockResolvedValueOnce({ ...user, sub: 'new-account' });
    const onDevice = vi.fn();

    let finishCatalog!: (value: ReturnType<typeof modelResponse>) => void;
    let failCatalog!: (error: Error) => void;
    modelFetch.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finishCatalog = resolve;
          failCatalog = reject;
        }),
    );
    const catalog = session.getModels().catch((error: unknown) => error);
    await vi.waitFor(() => expect(modelFetch).toHaveBeenCalledOnce());
    expect(modelFetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `Bearer ${tokens.access_token}`,
        }),
      }),
    );
    const authorization = session.signIn(onDevice);
    await vi.waitFor(() => expect(onDevice).toHaveBeenCalledOnce());
    expect(session.getIdentity()).toBe(identity);
    expect(await session.getAccessToken()).toBe(tokens.access_token);
    expect(readCachedSubscriptionCatalog().models).toEqual([
      'old-account-model',
    ]);
    expect(modelFetch).toHaveBeenCalledOnce();
    finishAuthorization(rotated);
    await authorization;
    expect(session.getIdentity()).not.toBe(identity);
    if (outcome === 'response')
      finishCatalog(modelResponse(['old-account-model']));
    else failCatalog(new TypeError('offline'));
    expect(await catalog).toMatchObject({ code: 'session_changed' });
    expect(await session.getAccessToken()).toBe(rotated.access_token);
    expect(readCachedSubscriptionCatalog().models).toEqual([]);
  },
);

// 【補足】新しい一覧で成功したらキャッシュは置き換わる。ユーザーが選んでいたモデル（old-model）が一覧から消えた場合、
// selectSubscriptionModel() は黙って別のモデルに切り替えず「/model で選び直して」というエラーを出す。
// 選択が無い場合は一覧の先頭が選ばれる。
it('replaces a successful catalog and never silently replaces a removed selection', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  modelFetch.mockResolvedValue(modelResponse(['old-model', 'next-model']));
  await session.getModels();
  modelFetch.mockResolvedValue(modelResponse(['next-model']));
  const result = await session.getModels();
  expect(result.models).toEqual(['next-model']);
  expect(() => selectSubscriptionModel(result.models, 'old-model')).toThrow(
    'Run /model',
  );
  expect(selectSubscriptionModel(result.models)).toBe('next-model');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(directory, { recursive: true, force: true });
});

// 【補足】保存済みトークンの有効期限を過去（1ms）に書き換え、次のアクセスでトークン更新が必要な状態にするヘルパー。
async function expire() {
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  saved.tokens.expiresAt = 1;
  await fs.writeFile(file, JSON.stringify(saved));
}

// 【補足】サインインの流れ: デバイス認可 → onDevice（UI にユーザーコードを表示）→ トークン取得 → ユーザー情報取得。
// ユーザー情報を取りに行く「前」にトークンがファイルへ保存されていること（取得に失敗してもやり直しで再承認が不要）、
// 新しいインスタンスでもファイルから復元できること、ファイル権限が 0600（所有者のみ読み書き）であること、
// 旧 Qwen OAuth のファイル（oauth_creds.json）は作らないことを確認する。
it('persists private credentials before identity lookup and restores them in a new instance', async () => {
  client.getUserInfo.mockImplementation(async () => {
    expect(
      JSON.parse(await fs.readFile(file, 'utf8')).tokens.access_token,
    ).toBe(tokens.access_token);
    return user;
  });
  const session = new QwenSubscriptionSession();
  const onDevice = vi.fn();
  expect(await session.signIn(onDevice)).toEqual(user);
  expect(onDevice).toHaveBeenCalledWith(device);
  expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
  expect(client.refreshToken).not.toHaveBeenCalled();
  if (process.platform !== 'win32')
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  await expect(
    fs.stat(path.join(directory, 'oauth_creds.json')),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

// 【補足】未ログインでユーザー情報を求めても、勝手にログインフローを始めず null を返すこと。
it('returns null for no session without requesting device authorization', async () => {
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();
  expect(client.requestDeviceAuthorization).not.toHaveBeenCalled();
});

// 【補足】別の OAuth 環境（baseUrl / clientId が違う）で取得された資格情報は、使いもせず、サインアウトでも
// 失効（revoke）させず、ファイルも消さないこと。別環境のトークンを誤ったサーバーへ送らないため。
it.each(['baseUrl', 'clientId'])(
  'does not reuse or revoke credentials for a different %s',
  async (key) => {
    await new QwenSubscriptionSession().signIn(() => {});
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    saved[key] =
      key === 'baseUrl' ? 'https://other.example.test' : 'other-client';
    await fs.writeFile(file, JSON.stringify(saved));
    client.getUserInfo.mockClear();
    const other = new QwenSubscriptionSession();
    expect(await other.getUserInfo()).toBeNull();
    await other.signOut();
    expect(client.getUserInfo).not.toHaveBeenCalled();
    expect(client.revokeToken).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeDefined();
  },
);

// 【補足】2 つのインスタンス（別プロセス相当）が同時に期限切れトークンを更新しようとしても、ファイルロックで直列化され、
// 実際の更新は 1 回だけになること。2 つ目はロック取得後にファイルを読み直し、更新済みのトークンを使う。
// リフレッシュトークンはローテーションされるので、同じトークンで 2 回更新すると 2 回目が invalid_grant になってしまう。
// 保存されるのはアクセス・リフレッシュの両トークンを含む新しい組と、未来の有効期限。
it('serializes concurrent refreshes and replaces the complete token pair', async () => {
  await new QwenSubscriptionSession().signIn(() => {});
  await expire();
  const a = new QwenSubscriptionSession();
  const b = new QwenSubscriptionSession();
  expect(await Promise.all([a.getUserInfo(), b.getUserInfo()])).toEqual([
    user,
    user,
  ]);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
  expect(client.refreshToken).toHaveBeenCalledWith(
    tokens.refresh_token,
    undefined,
  );
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  expect(saved.tokens).toMatchObject(rotated);
  expect(saved.tokens.expiresAt).toBeGreaterThan(Date.now());
  expect(client.getUserInfo).toHaveBeenLastCalledWith(
    rotated.access_token,
    undefined,
  );
});

// 【補足】ユーザー情報取得が 401 なら、トークンを 1 回更新して再試行する。ブラウザでのログインはやり直さない。
it('refreshes once after a 401 without opening a new authorization flow', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.getUserInfo.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_token', 401),
  );
  expect(await session.getUserInfo()).toEqual(user);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
});

// 【補足】トークン更新が invalid_grant（リフレッシュトークンが無効）なら資格情報を消し、エラーを返す。
// 再ログインを自動では始めず、以後は未ログイン（null）として呼び出し側（UI）に判断を任せる。
it('clears an invalid refresh grant and leaves reauthorization to the caller', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  client.refreshToken.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_grant', 400),
  );
  await expect(session.getUserInfo()).rejects.toMatchObject({
    code: 'invalid_grant',
  });
  expect(await session.getUserInfo()).toBeNull();
  expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
});

// 【補足】トークン更新が一時的な通信失敗なら、資格情報（古いリフレッシュトークン）を残し、次回の呼び出しで回復できること。
it('preserves credentials on transient refresh failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  client.refreshToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.getUserInfo()).rejects.toThrow('fetch failed');
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens.refresh_token).toBe(
    tokens.refresh_token,
  );
  expect(await session.getUserInfo()).toEqual(user);
});

// 【補足】再サインインで新しいトークンを受け取った後、ユーザー情報取得だけが失敗した場合も、新しいトークンは保存済みで
// 新しいインスタンスから使えること。ユーザーに再びブラウザでの承認をさせないため。
it('keeps newly exchanged tokens when identity lookup fails so retry does not authorize again', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.pollForToken.mockResolvedValueOnce(rotated);
  client.getUserInfo.mockRejectedValueOnce(
    new SubscriptionOAuthError('invalid_response', 503),
  );
  await expect(session.signIn(() => {})).rejects.toMatchObject({ status: 503 });
  const restored = new QwenSubscriptionSession();
  expect(await restored.getAccessToken()).toBe(rotated.access_token);
  expect(await restored.getUserInfo()).toEqual(user);
  expect(client.pollForToken).toHaveBeenCalledTimes(2);
});

// 【補足】サインアウト時は「最新の（ローテーション後の）」リフレッシュトークンを失効させる。失効の通信が失敗しても、
// ローカルの資格情報は削除済みでログアウト状態になること（エラー自体は呼び出し元へ返す）。
it('revokes the rotated refresh token and clears local credentials even on network failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  await session.getUserInfo();
  client.revokeToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.signOut()).rejects.toThrow('fetch failed');
  expect(client.revokeToken).toHaveBeenCalledWith(
    rotated.refresh_token,
    'refresh_token',
    undefined,
  );
  expect(await session.getUserInfo()).toBeNull();
});

// 【補足】サインインのポーリング中に別プロセスがサインアウトした場合、ポーリング完了後にトークンを書き戻さず
// session_changed で失敗すること。ユーザーが明示的にログアウトしたのに、裏で復活してしまうのを防ぐ。
// started / finish で「ポーリング開始」と「ポーリング完了」のタイミングをテストから制御している。
it('does not resurrect an in-flight login after another session signs out', async () => {
  let finish!: (value: typeof tokens) => void;
  let started!: () => void;
  const polling = new Promise<void>((resolve) => {
    started = resolve;
  });
  client.pollForToken.mockImplementationOnce(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const result = new QwenSubscriptionSession().signIn(() => {});
  const outcome = result.then(
    () => null,
    (error: unknown) => error,
  );
  await polling;
  await new QwenSubscriptionSession().signOut();
  finish(tokens);
  expect(await outcome).toMatchObject({ code: 'session_changed' });
  expect(await new QwenSubscriptionSession().getUserInfo()).toBeNull();
});

// 【補足】再サインインのポーリング中に、別プロセスで次の出来事が起きた場合:
// - new sign-in: 別プロセスが先にサインインを完了した → こちらの完了は session_changed で破棄し、相手のトークンが残る
// - invalid refresh grant: 別プロセスでトークン更新が失敗し資格情報が消えた → こちらのサインインはそのまま成功し、
//   新しいトークンで再びログイン状態になる（ユーザーが求めた再ログインなので、ログアウトとは区別する）
it.each(['new sign-in', 'invalid refresh grant'])(
  'handles a %s while reauthorizing',
  async (event) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    let finish!: (value: typeof rotated) => void;
    client.pollForToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const authorization = session.signIn(() => {});
    const outcome = authorization.catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(client.pollForToken).toHaveBeenCalledTimes(2),
    );

    const other = new QwenSubscriptionSession();
    if (event === 'new sign-in') {
      await other.signIn(() => {});
      finish(rotated);
      expect(await outcome).toMatchObject({ code: 'session_changed' });
      expect(await other.getAccessToken()).toBe(tokens.access_token);
    } else {
      await expire();
      client.refreshToken.mockRejectedValueOnce(
        new SubscriptionOAuthError('invalid_grant', 400),
      );
      await expect(other.getAccessToken()).rejects.toMatchObject({
        code: 'invalid_grant',
      });
      expect(other.isSignedIn()).toBe(false);
      finish(rotated);
      await expect(outcome).resolves.toEqual(user);
      expect(await other.getAccessToken()).toBe(rotated.access_token);
    }
  },
);

// 【補足】ポーリング中にユーザーがキャンセル（abort）した場合、たとえトークンが返ってきてもファイルに保存せず、
// ユーザー情報も取りに行かないこと。
it('does not write tokens when login was cancelled before polling completed', async () => {
  const abort = new AbortController();
  client.pollForToken.mockImplementationOnce(async () => {
    abort.abort();
    return tokens;
  });
  await expect(
    new QwenSubscriptionSession().signIn(() => {}, abort.signal),
  ).rejects.toThrow();
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeUndefined();
  expect(client.getUserInfo).not.toHaveBeenCalled();
});

// 【補足】既にログイン済みの状態で再サインインが失敗（キャンセル・デバイス認可の通信失敗・ユーザーの拒否・期限切れ）した場合、
// 以前のログイン（identity・アクセストークン・モデル一覧キャッシュ）がそのまま残り、失効処理も行われないこと。
// 再ログインを試して失敗しただけで、使えていたログインまで失うのを防ぐ。
it.each(['cancel', 'device failure', 'access_denied', 'expired_token'])(
  'preserves the previous account and model cache after authorization %s',
  async (failure) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    const identity = session.getIdentity();
    modelFetch.mockResolvedValue(modelResponse(['served']));
    await session.getModels();
    const abort = new AbortController();
    client.requestDeviceAuthorization.mockImplementationOnce(async () => {
      if (failure === 'device failure') {
        throw new SubscriptionOAuthError(
          'network_error',
          undefined,
          undefined,
          undefined,
          'device',
        );
      }
      return device;
    });
    if (failure === 'cancel') {
      client.pollForToken.mockImplementationOnce(async () => {
        abort.abort();
        return rotated;
      });
    } else if (failure !== 'device failure') {
      client.pollForToken.mockRejectedValueOnce(
        new SubscriptionOAuthError(
          failure,
          400,
          undefined,
          undefined,
          'exchange',
        ),
      );
    }
    await expect(session.signIn(() => {}, abort.signal)).rejects.toMatchObject(
      failure === 'cancel'
        ? { name: 'AbortError' }
        : { code: failure === 'device failure' ? 'network_error' : failure },
    );
    expect(session.getIdentity()).toBe(identity);
    expect(await session.getAccessToken()).toBe(tokens.access_token);
    expect(readCachedSubscriptionCatalog().models).toEqual(['served']);
    expect(client.revokeToken).not.toHaveBeenCalled();
  },
);

// 【補足】トークン更新の途中で別プロセスがサインアウトを始めた場合、サインアウトはロックにより更新の完了を待ち、
// 更新後の新しいリフレッシュトークンを失効させて資格情報を消すこと。古いトークンを失効させて
// 新しいトークンが残ってしまう（ログアウトしたのに使える資格情報が残る）事態を防ぐ。
it('serializes sign-out after an in-flight refresh so refreshed credentials are removed', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  let finish!: (value: typeof rotated) => void;
  let started!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    started = resolve;
  });
  client.refreshToken.mockImplementationOnce(() => {
    started();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const query = session.getUserInfo();
  await refreshing;
  const signOut = new QwenSubscriptionSession().signOut();
  finish(rotated);
  await query;
  await signOut;
  expect(client.revokeToken).toHaveBeenLastCalledWith(
    rotated.refresh_token,
    'refresh_token',
    undefined,
  );
  expect(await session.getUserInfo()).toBeNull();
});

// 【補足】資格情報ファイルが壊れている場合、中身（秘密値を含み得る）をエラーメッセージに含めず、定型文で失敗すること。
it('does not disclose malformed credential contents in errors', async () => {
  await fs.writeFile(file, '{"access_token":"synthetic-secret",BROKEN');
  await expect(new QwenSubscriptionSession().getUserInfo()).rejects.toThrow(
    'Invalid Qwen Subscription credentials.',
  );
});

// 【補足】別プロセス（ここではテスト自身が proper-lockfile でロックを取得）がロックを持っている間に呼び出し元が中断したら、
// ロック待ちをやめて AbortError で終わり、通信は行わないこと。500ms 以内に終わらなければ失敗とみなす。
// 他プロセスのロックを奪ったり解除したりしないこと（lockfile.check が true のまま）も確認する。
it('cancels while another process holds the credential lock without issuing a request', async () => {
  const release = await lockfile.lock(file, { realpath: false });
  const lock = vi.spyOn(lockfile, 'lock');
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = new QwenSubscriptionSession()
      .getUserInfo(abort.signal)
      .then(
        () => 'unexpected-success',
        (error: unknown) => error,
      );
    await vi.waitFor(() => expect(lock).toHaveBeenCalled());
    abort.abort();
    const result = await Promise.race([
      outcome,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('still-waiting-for-lock'), 500);
      }),
    ]);
    expect(result).toMatchObject({ name: 'AbortError' });
    expect(client.getUserInfo).not.toHaveBeenCalled();
    expect(client.refreshToken).not.toHaveBeenCalled();
    expect(await lockfile.check(file, { realpath: false })).toBe(true);
  } finally {
    clearTimeout(timer);
    await release();
  }
});

// 【補足】ユーザー情報取得・トークン更新が 429（Retry-After 60 秒）だった場合、その待機期限をファイルに保存し、
// 別インスタンス（別プロセス）からの呼び出しも期限まではサーバーへ送らずに同じエラーを返すこと。
// Date.now をスパイして時刻を固定・前進させ、60 秒後には再び通信して成功することを確認する。
// プロセスごとに待ち時間を忘れると、複数の CLI が同時にサーバーへ再送してレート制限を悪化させるため。
it.each(['userinfo', 'refresh'] as const)(
  'persists %s Retry-After across session instances',
  async (stage) => {
    const session = new QwenSubscriptionSession();
    await session.signIn(() => {});
    if (stage === 'refresh') await expire();
    const request =
      stage === 'refresh' ? client.refreshToken : client.getUserInfo;
    request.mockClear();
    request.mockRejectedValueOnce(
      new SubscriptionOAuthError('rate_limited', 429, 'private detail', 60_000),
    );
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await expect(session.getUserInfo()).rejects.toMatchObject({
        code: 'rate_limited',
        stage,
      });
      await expect(
        new QwenSubscriptionSession().getUserInfo(),
      ).rejects.toMatchObject({
        code: 'rate_limited',
        stage,
        retryAfterMs: 60_000,
      });
      expect(request).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 60_000);
      expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  },
);

// 【補足】初回サインインでユーザー情報取得が通信失敗した場合、エラーに段階（stage: userinfo）とコード（network_error）が付くこと。
// トークンは保存済みなので、次の呼び出しではブラウザでの承認（pollForToken）をやり直さずに回復できる。
it('tags a failed first identity query and can recover without another token exchange', async () => {
  client.getUserInfo.mockRejectedValueOnce(new TypeError('fetch failed'));
  const session = new QwenSubscriptionSession();
  await expect(session.signIn(() => {})).rejects.toMatchObject({
    code: 'network_error',
    stage: 'userinfo',
  });
  expect(await new QwenSubscriptionSession().getUserInfo()).toEqual(user);
  expect(client.pollForToken).toHaveBeenCalledTimes(1);
});

// 【補足】サインアウトの失敗を 2 種類に区別する:
// - サーバーでの失効（revoke）の失敗 → stage: revoke（ローカルは既にログアウト済み）
// - ローカルの資格情報ファイル削除の失敗（権限エラーなど）→ stage: cleanup、code: credentials_error。
//   この場合はファイルが残っているのでサーバーでの失効も行わない（revokeToken は最初の 1 回だけ）
// UI は段階によって「ネットワークを確認して」「ファイル権限を確認して」と案内を変える。
it('distinguishes remote revocation failure from local credential cleanup failure', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.revokeToken.mockRejectedValueOnce(new TypeError('fetch failed'));
  await expect(session.signOut()).rejects.toMatchObject({ stage: 'revoke' });
  await session.signIn(() => {});
  vi.mocked(fs.rm).mockRejectedValueOnce(
    Object.assign(new Error('permission denied'), { code: 'EACCES' }),
  );
  await expect(session.signOut()).rejects.toMatchObject({
    stage: 'cleanup',
    code: 'credentials_error',
  });
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens).toBeDefined();
  expect(client.revokeToken).toHaveBeenCalledTimes(1);
});

// 【補足】デバイス認可の開始要求が 429 だった場合も待機期限が保存され、新しいインスタンスでのやり直しも期限まではサーバーへ送らない。
it('honors device authorization Retry-After when a new session retries login', async () => {
  client.requestDeviceAuthorization.mockRejectedValueOnce(
    new SubscriptionOAuthError('rate_limited', 429, undefined, 60_000),
  );
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await expect(
      new QwenSubscriptionSession().signIn(() => {}),
    ).rejects.toMatchObject({ stage: 'device', retryAfterMs: 60_000 });
    await expect(
      new QwenSubscriptionSession().signIn(() => {}),
    ).rejects.toMatchObject({ stage: 'device', retryAfterMs: 60_000 });
    expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 60_000);
    expect(await new QwenSubscriptionSession().signIn(() => {})).toEqual(user);
    expect(client.requestDeviceAuthorization).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

// 【補足】推論（LLM 呼び出し）用のアクセストークン取得では、ユーザー情報（会員種別）の問い合わせもトークン更新も行わないこと。
// 推論のたびに余計な通信をすると遅くなるため。
it('obtains an inference token without repeating membership requests', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  client.getUserInfo.mockClear();
  expect(await session.getAccessToken()).toBe(tokens.access_token);
  expect(client.getUserInfo).not.toHaveBeenCalled();
  expect(client.refreshToken).not.toHaveBeenCalled();
});

// 【補足】期限切れなら推論用トークンの取得時にも更新し、ローテーション後のリフレッシュトークンを保存すること。
it('refreshes an expired inference token and persists the rotated pair', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  await expire();
  expect(await session.getAccessToken()).toBe(rotated.access_token);
  expect(JSON.parse(await fs.readFile(file, 'utf8')).tokens.refresh_token).toBe(
    rotated.refresh_token,
  );
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
});

// 【補足】複数の推論要求が同時に 401 になり、同じ「拒否されたトークン」を渡して更新を求めても、更新は 1 回だけで、
// 全員が新しいトークンを受け取ること。2 つ目はロック取得後、ファイルのトークンが拒否されたものと違う
// （＝既に誰かが更新済み）ことに気付いて、そのまま新しいトークンを使う。
it('only rotates once for concurrent inference failures using the same rejected token', async () => {
  await new QwenSubscriptionSession().signIn(() => {});
  expect(
    await Promise.all([
      new QwenSubscriptionSession().getAccessToken(
        undefined,
        tokens.access_token,
      ),
      new QwenSubscriptionSession().getAccessToken(
        undefined,
        tokens.access_token,
      ),
    ]),
  ).toEqual([rotated.access_token, rotated.access_token]);
  expect(client.refreshToken).toHaveBeenCalledTimes(1);
});

// 【補足】サインアウト後は、同じインスタンスからでも古いアクセストークンを返さず session_changed になること。
it('does not return cached inference credentials after signout', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  expect(await session.getAccessToken()).toBe(tokens.access_token);
  await session.signOut();
  await expect(session.getAccessToken()).rejects.toMatchObject({
    code: 'session_changed',
  });
});

// 【補足】ファイルの baseUrl が別環境のものに変わっていたら、推論用トークンを返さず、更新も試みないこと。
it('rejects inference token access in a different authentication environment', async () => {
  const session = new QwenSubscriptionSession();
  await session.signIn(() => {});
  const credentials = JSON.parse(await fs.readFile(file, 'utf8'));
  credentials.baseUrl = 'https://other.example';
  await fs.writeFile(file, JSON.stringify(credentials));
  await expect(session.getAccessToken()).rejects.toMatchObject({
    code: 'session_changed',
  });
  expect(client.refreshToken).not.toHaveBeenCalled();
});
