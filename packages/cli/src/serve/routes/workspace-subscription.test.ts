/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: workspace-subscription.ts の registerWorkspaceSubscriptionRoutes() が登録する
// Qwen Subscription 有効化ルート（POST /workspaces/:workspace/auth/subscription と
// POST /auth/subscription/model）の単体テスト。
// express アプリに実ルートを登録し、supertest で HTTP リクエストを送って以下を検証する:
//   - 会員種別（plus/pro）チェック・モデルカタログ取得の失敗時のエラー変換（ステータス・code・Retry-After 情報）
//   - settingsScope（'provider' / 'user' / 未指定）ごとの保存先ワークスペースとスコープ（User / Workspace）
//   - 強制認証ポリシー（security.auth.enforcedType）による拒否、世代ガード（generationGuard）クローズ時の中断
//   - 保存後のランタイム同期（syncModelProvidersRuntime / reloadModelProviders）の結果伝搬
// 外部 API（QwenSubscriptionSession）と設定読み込み（loadSettings）はモックに置き換えている。
import express from 'express';
import request from 'supertest';
import { homedir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { registerWorkspaceSubscriptionRoutes } from './workspace-subscription.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import {
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SettingScope } from '../../config/settings.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるため、ファクトリ内から参照する
// モック関数はここで作る（vi.mock はファイル先頭へ巻き上げられるので通常の const だと未初期化になる）。
//   - userInfo: QwenSubscriptionSession.getUserInfo（会員種別の問い合わせ）
//   - models: QwenSubscriptionSession.getModels（利用可能モデルのカタログ取得）
//   - loadSettings: 設定ファイル読み込み（テストごとに設定内容を差し替える）
const mocks = vi.hoisted(() => ({
  userInfo: vi.fn(),
  models: vi.fn(),
  loadSettings: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getUserInfo = mocks.userInfo;
    getModels = mocks.models;
  },
}));
// 【補足】settings.js は SettingScope などの実体を残し（original() で本物を取り込む）、
// loadSettings だけモックに差し替える部分モック。
vi.mock('../../config/settings.js', async (original) => ({
  ...(await original<typeof import('../../config/settings.js')>()),
  loadSettings: mocks.loadSettings,
}));
// 【補足】各テスト前の初期状態: DEV 環境変数を消し（開発モードの特例を無効化）、
// 会員種別は 'pro'、モデルカタログは ['qwen3.8-max']、設定は「信頼済み・ワークスペース設定有効・
// ポリシーなし」にリセットする。個々のテストはここから必要な部分だけ上書きする。
beforeEach(() => {
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  mocks.userInfo.mockReset().mockResolvedValue({ member_type: 'pro' });
  mocks.models
    .mockReset()
    .mockResolvedValue({ models: ['qwen3.8-max'], cached: false });
  mocks.loadSettings.mockReset().mockReturnValue({
    merged: {},
    isTrusted: true,
    workspaceSettingsActive: true,
    workspace: { settings: { modelProviders: {} } },
    user: { settings: {} },
  });
});
afterEach(() => vi.unstubAllEnvs());
// 【補足】テスト用の express アプリを組み立てるヘルパー。
// ワークスペースレジストリに primary（'/primary'）と secondary（'/secondary'、trusted は引数で切替）の
// 2 ランタイムを登録する。ランタイムは必要なプロパティだけを持つ偽オブジェクトを
// `as unknown as WorkspaceRuntime` で型を合わせている（Java のダウンキャストに近い強制変換）。
// persistSettings は本番同様に「writes が関数なら最新設定（fresh）を渡して評価」してから
// モック persistSettings に渡すので、テストでは最終的な書き込み内容を検証できる。
// mutate は認可ミドルウェアを素通しにしている。戻り値で各モック・ガードをテスト側に返す。
function setup(trusted = true) {
  const guard = createWorkspaceGenerationGuard();
  const primaryGuard = createWorkspaceGenerationGuard();
  const reloadModelProviders = vi.fn().mockResolvedValue({ status: 'applied' });
  const runtime = {
    workspaceId: 'secondary',
    workspaceCwd: '/secondary',
    primary: false,
    trusted,
    removable: true,
    bridge: { knownClientIds: () => new Set<string>() },
    generationGuard: guard,
    workspaceService: { reloadModelProviders },
  } as unknown as WorkspaceRuntime;
  const persistSettings = vi.fn().mockResolvedValue(undefined);
  const syncModelProvidersRuntime = vi
    .fn()
    .mockResolvedValue({ status: 'applied' });
  const app = express();
  app.use(express.json());
  registerWorkspaceSubscriptionRoutes(app, {
    qwenCodeVersion: '0.0.0-test',
    workspaceRegistry: createWorkspaceRegistry([
      {
        ...runtime,
        workspaceId: 'primary',
        workspaceCwd: '/primary',
        primary: true,
        trusted: true,
        generationGuard: primaryGuard,
        workspaceService: { reloadModelProviders: vi.fn() },
      } as unknown as WorkspaceRuntime,
      runtime,
    ]),
    mutate: () => (_req, _res, next) => next(),
    persistSettings: async (cwd, writes, assertGenerationOpen) => {
      assertGenerationOpen?.();
      const fresh = mocks.loadSettings(cwd);
      await persistSettings(
        cwd,
        typeof writes === 'function' ? writes(fresh) : writes,
        assertGenerationOpen,
      );
    },
    syncModelProvidersRuntime,
    sendBridgeError: (res) => {
      res.status(409).json({ code: 'runtime_unavailable' });
    },
  });
  return {
    app,
    guard,
    primaryGuard,
    persistSettings,
    reloadModelProviders,
    syncModelProvidersRuntime,
  };
}
// 【補足】X-Qwen-Client-Id にブリッジ未登録のクライアント ID を付けた場合、外部 API 呼び出し（getUserInfo）や
// 設定保存より前に 400 invalid_client_id で拒否されることを検証する。
// 不正なクライアントからの要求で副作用（アカウント問い合わせ・設定書き換え）が起きないことの確認。
it('rejects an unregistered first-login client ID before account activation', async () => {
  const { app, persistSettings, reloadModelProviders } = setup();
  const response = await request(app)
    .post('/workspaces/secondary/auth/subscription')
    .set('X-Qwen-Client-Id', 'unregistered-vscode-client')
    .send({});
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('invalid_client_id');
  expect(mocks.userInfo).not.toHaveBeenCalled();
  expect(persistSettings).not.toHaveBeenCalled();
  expect(reloadModelProviders).not.toHaveBeenCalled();
});

// 【補足】getUserInfo / getModels が SubscriptionOAuthError を投げたとき、その情報（code・message・
// 上流ステータス・失敗段階 stage・retryAfterMs）がレスポンスにそのまま保たれることを検証する。
// 各行は [失敗させる操作, stage, code, 上流ステータス, message]。
// 上流ステータスが 400 未満（例: 200 の invalid_response）なら 502 に置き換わり、stage 未指定なら 'models' になる。
// クライアント（Desktop/VS Code）が「再ログインが必要」「待ってから再試行」などを判別できるようにするため。
it.each([
  ['userinfo', 'refresh', 'invalid_grant', 400, 'Your session has expired.'],
  [
    'userinfo',
    'userinfo',
    'rate_limited',
    429,
    'Please wait before checking membership.',
  ],
  [
    'models',
    undefined,
    'request_failed',
    403,
    'Your account cannot access this model catalog.',
  ],
  ['userinfo', 'userinfo', 'invalid_response', 200, undefined],
] as const)(
  'preserves %s failures during activation (%s)',
  async (operation, stage, code, status, message) => {
    const { app, persistSettings } = setup();
    mocks[operation === 'userinfo' ? 'userInfo' : 'models'].mockRejectedValue(
      new SubscriptionOAuthError(code, status, message, 30_000, stage),
    );
    const response = await request(app).post(
      '/workspaces/secondary/auth/subscription',
    );
    expect(response.status).toBe(status >= 400 ? status : 502);
    expect(response.body).toMatchObject({
      code,
      ...(message ? { message } : {}),
      errorStatus: status,
      errorStage: stage ?? 'models',
      retryAfterMs: 30_000,
    });
    expect(persistSettings).not.toHaveBeenCalled();
  },
);

// 【補足】settingsScope ごとの保存先を検証する表駆動テスト。各行は
// [ラベル, primary 側のワークスペース設定 project, リクエストの settingsScope, 期待される保存スコープ]。
//   - 'provider': primary（'/primary'）の設定に保存。スコープは getPersistScopeForModelSelection() の判定
//     （ワークスペース設定に modelProviders があれば Workspace、無ければ User）に従う。
//     保存後は syncModelProvidersRuntime で同期し、secondary の reloadModelProviders は呼ばない。
//   - 'user': secondary のパス基準で User スコープへ保存し、secondary ランタイムを再読込する。
//   - 未指定（legacy）: secondary の Workspace スコープへ保存する（従来の挙動）。
// loadSettings のモックは、'provider' のときだけ primary と secondary で異なる設定を返し、
// 判定が「primary 側の設定」で行われることを確かめている（secondary 側の設定は逆の結果になるようにしてある）。
// リクエストで送った baseUrl / apiKey は無視され、常に QWEN_SUBSCRIPTION_BASE_URL が保存されることも確認する。
it.each([
  ['project', { modelProviders: {} }, 'provider', SettingScope.Workspace],
  [
    'user',
    { security: { auth: { selectedType: 'openai' } }, model: { name: 'api' } },
    'provider',
    SettingScope.User,
  ],
  ['fresh', {}, 'provider', SettingScope.User],
  ['VS Code user default', { modelProviders: {} }, 'user', SettingScope.User],
  ['legacy workspace default', {}, undefined, SettingScope.Workspace],
] as const)(
  'persists the subscription for the %s case',
  async (_label, project, settingsScope, scope) => {
    mocks.loadSettings.mockImplementation((cwd: string) => ({
      merged: {},
      isTrusted: true,
      workspaceSettingsActive: true,
      workspace: {
        settings:
          settingsScope !== 'provider' || cwd === '/primary'
            ? project
            : Object.hasOwn(project, 'modelProviders')
              ? {}
              : { modelProviders: {} },
      },
      user: { settings: { modelProviders: {} } },
    }));
    const {
      app,
      persistSettings,
      reloadModelProviders,
      syncModelProvidersRuntime,
    } = setup();
    const response = await request(app)
      .post('/workspaces/secondary/auth/subscription')
      .send({
        settingsScope,
        baseUrl: 'https://other.example',
        apiKey: 'ignored',
      });
    expect(response.status).toBe(200);
    expect(mocks.models).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      '0.0.0-test',
    );
    expect(persistSettings).toHaveBeenCalledWith(
      settingsScope === 'provider' ? '/primary' : '/secondary',
      [
        {
          scope,
          key: 'security.auth.selectedType',
          value: 'qwen-subscription',
        },
        {
          scope,
          key: 'model.name',
          value: 'qwen3.8-max',
        },
        {
          scope,
          key: 'model.baseUrl',
          value: QWEN_SUBSCRIPTION_BASE_URL,
        },
      ],
      expect.any(Function),
    );
    if (settingsScope === 'provider') {
      expect(syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
        'POST /workspaces/:workspace/auth/subscription',
        scope,
      );
      expect(reloadModelProviders).not.toHaveBeenCalled();
    } else {
      expect(syncModelProvidersRuntime).not.toHaveBeenCalled();
      expect(reloadModelProviders).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceCwd: '/secondary' }),
      );
    }
    expect(response.body).toEqual({
      authType: 'qwen-subscription',
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'applied' },
    });
  },
);

// 【補足】アカウント問い合わせ（getModels の await 中）に設定ファイルが変わった場合、保存時には
// 「最新の設定」で判断することを検証する。getModels のモック内で loadSettings の返り値を差し替えて再現する。
//   - 'catalog': primary に modelProviders が追加された → 保存スコープが Workspace に変わる。
//   - 'policy': secondary に enforcedType='openai' が追加された → 403 auth_type_enforced で保存しない。
// リクエスト受付時点の古い設定で書き込むと、強制ポリシーをすり抜けたり誤ったスコープへ保存したりするため。
it.each(['catalog', 'policy'] as const)(
  'uses the updated project %s after account lookup',
  async (change) => {
    const { app, persistSettings } = setup();
    const initial = {
      merged: {},
      isTrusted: true,
      workspaceSettingsActive: true,
      workspace: { settings: {} },
      user: { settings: { modelProviders: {} } },
    };
    mocks.loadSettings.mockReturnValue(initial);
    mocks.models.mockImplementation(async () => {
      mocks.loadSettings.mockImplementation((cwd: string) =>
        change === 'catalog' && cwd === '/primary'
          ? { ...initial, workspace: { settings: { modelProviders: {} } } }
          : change === 'policy' && cwd === '/secondary'
            ? {
                ...initial,
                merged: { security: { auth: { enforcedType: 'openai' } } },
              }
            : initial,
      );
      return { models: ['qwen3.8-max'], cached: false };
    });

    const response = await request(app)
      .post('/workspaces/secondary/auth/subscription')
      .send({ settingsScope: 'provider' });

    if (change === 'policy') {
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('auth_type_enforced');
      expect(persistSettings).not.toHaveBeenCalled();
    } else {
      expect(response.status).toBe(200);
      expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
        '/primary',
        ['security.auth.selectedType', 'model.name', 'model.baseUrl'].map(
          (key) =>
            expect.objectContaining({ scope: SettingScope.Workspace, key }),
        ),
        expect.any(Function),
      );
    }
  },
);

// 【補足】ワークスペース非依存ルート POST /auth/subscription/model を settingsScope なしで呼ぶと、
// ホームディレクトリ基準のグローバル設定（ワークスペース設定をスキップ）だけでポリシーを確認し、
// モデル ID を返すだけで保存もランタイム同期もしないことを検証する。
it('selects the account model using global settings only', async () => {
  const {
    app,
    persistSettings,
    reloadModelProviders,
    syncModelProvidersRuntime,
  } = setup();
  const response = await request(app).post('/auth/subscription/model');

  expect(response.status).toBe(200);
  expect(response.body).toEqual({ modelId: 'qwen3.8-max' });
  expect(mocks.loadSettings).toHaveBeenCalledExactlyOnceWith(homedir(), {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: true,
  });
  expect(persistSettings).not.toHaveBeenCalled();
  expect(reloadModelProviders).not.toHaveBeenCalled();
  expect(syncModelProvidersRuntime).not.toHaveBeenCalled();
});

// 【補足】Desktop 単体利用（ワークスペース指定なし）で settingsScope='provider' を送った場合、
// primary の設定に保存し、スコープは primary 設定の modelProviders の有無で User / Workspace に決まること、
// 保存後に syncModelProvidersRuntime がそのスコープで 1 回だけ呼ばれることを検証する。
it.each([SettingScope.User, SettingScope.Workspace])(
  'saves the standalone Desktop selection using the primary settings (%s)',
  async (scope) => {
    const { app, persistSettings, syncModelProvidersRuntime } = setup();
    mocks.loadSettings.mockReturnValue({
      merged: {},
      isTrusted: true,
      workspace: {
        settings:
          scope === SettingScope.Workspace ? { modelProviders: {} } : {},
      },
      user: { settings: {} },
    });
    const response = await request(app)
      .post('/auth/subscription/model')
      .send({ settingsScope: 'provider' });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'applied' },
    });
    expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
      '/primary',
      [
        {
          scope,
          key: 'security.auth.selectedType',
          value: 'qwen-subscription',
        },
        { scope, key: 'model.name', value: 'qwen3.8-max' },
        {
          scope,
          key: 'model.baseUrl',
          value: QWEN_SUBSCRIPTION_BASE_URL,
        },
      ],
      expect.any(Function),
    );
    expect(syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
      'POST /auth/subscription/model',
      scope,
    );
  },
);

it.each([
  '/workspaces/secondary/auth/subscription',
  '/auth/subscription/model',
])(
  // 【補足】設定保存後のランタイム同期（syncModelProvidersRuntime）が失敗しても、保存自体は完了しているので
  // 200 を返し runtimeSync.status='failed' で失敗を伝えることを検証する（両ルート共通）。
  // toHaveBeenCalledBefore で「保存 → 同期」の順序も確認している。
  'reports a saved selection when provider sync fails at %s',
  async (route) => {
    const { app, persistSettings, syncModelProvidersRuntime } = setup();
    syncModelProvidersRuntime.mockRejectedValue(new Error('Reload failed'));
    const response = await request(app)
      .post(route)
      .send({ settingsScope: 'provider' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      modelId: 'qwen3.8-max',
      runtimeSync: { status: 'failed' },
    });
    expect(persistSettings).toHaveBeenCalledBefore(syncModelProvidersRuntime);
  },
);

// 【補足】グローバル設定で別の認証方式（openai）が強制されている場合、外部 API へ問い合わせる前に
// 403 auth_type_enforced で拒否することを検証する（ポリシー違反時はアカウント情報にも触れない）。
it('rejects account model discovery under a global authentication policy', async () => {
  const { app, persistSettings, reloadModelProviders } = setup();
  mocks.loadSettings.mockReturnValue({
    workspaceSettingsActive: false,
    merged: { security: { auth: { enforcedType: 'openai' } } },
  });
  const response = await request(app)
    .post('/auth/subscription/model')
    .send({ settingsScope: 'provider' });

  expect(response.status).toBe(403);
  expect(response.body.code).toBe('auth_type_enforced');
  expect(mocks.userInfo).not.toHaveBeenCalled();
  expect(mocks.models).not.toHaveBeenCalled();
  expect(persistSettings).not.toHaveBeenCalled();
  expect(reloadModelProviders).not.toHaveBeenCalled();
});

it.each([
  { ownsProviders: false, globalPolicy: false, status: 200 },
  { ownsProviders: true, globalPolicy: false, status: 403 },
  { ownsProviders: false, globalPolicy: true, status: 403 },
])(
  // 【補足】Desktop 単体利用で 'provider' 保存するときのポリシー再検査を検証する。
  // primary の設定（merged）は常に enforcedType='openai' を含むが、検査対象になるかは保存スコープ次第:
  //   - ownsProviders=false, globalPolicy=false: User スコープ保存なのでグローバル設定だけを検査 → 200。
  //   - ownsProviders=true: primary が modelProviders を持つので Workspace 保存 → primary のポリシーで 403。
  //   - globalPolicy=true: getModels 中にグローバル設定もポリシー付きに変わる → 保存直前の再検査で 403。
  // `$ownsProviders` のような `$名前` はテスト名にオブジェクトの値を埋め込む vitest の書式。
  'checks the standalone Desktop save policy (primary providers: $ownsProviders, global policy changes: $globalPolicy)',
  async ({ ownsProviders, globalPolicy, status }) => {
    const { app, persistSettings } = setup();
    const restricted = { security: { auth: { enforcedType: 'openai' } } };
    let accountPolicyChanged = false;
    mocks.loadSettings.mockImplementation((cwd: string) => ({
      merged: cwd === '/primary' || accountPolicyChanged ? restricted : {},
      isTrusted: true,
      workspace: {
        settings:
          cwd === '/primary' && ownsProviders ? { modelProviders: {} } : {},
      },
      user: { settings: {} },
    }));
    mocks.models.mockImplementation(async () => {
      accountPolicyChanged = globalPolicy;
      return { models: ['qwen3.8-max'], cached: false };
    });

    const response = await request(app)
      .post('/auth/subscription/model')
      .send({ settingsScope: 'provider' });

    expect(response.status).toBe(status);
    if (status === 200) {
      expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
        '/primary',
        [
          {
            scope: SettingScope.User,
            key: 'security.auth.selectedType',
            value: 'qwen-subscription',
          },
          { scope: SettingScope.User, key: 'model.name', value: 'qwen3.8-max' },
          {
            scope: SettingScope.User,
            key: 'model.baseUrl',
            value: QWEN_SUBSCRIPTION_BASE_URL,
          },
        ],
        expect.any(Function),
      );
    } else {
      expect(response.body.code).toBe('auth_type_enforced');
      expect(persistSettings).not.toHaveBeenCalled();
    }
  },
);

// 【補足】ワークスペース設定が使えない（workspaceSettingsActive=false、プロジェクトフォルダーでない等）のに
// Workspace スコープへ保存しようとした場合、外部 API 呼び出し前に 409 workspace_settings_unavailable を返すことを検証する。
it('rejects activation when project settings are unavailable', async () => {
  const { app, persistSettings } = setup();
  mocks.loadSettings.mockReturnValue({ workspaceSettingsActive: false });
  const response = await request(app).post(
    '/workspaces/secondary/auth/subscription',
  );

  expect(response.status).toBe(409);
  expect(response.body.code).toBe('workspace_settings_unavailable');
  expect(mocks.userInfo).not.toHaveBeenCalled();
  expect(persistSettings).not.toHaveBeenCalled();
});

// 【補足】認証情報の読み込みなどローカル側の失敗（上流ステータスなし）では 502 を返し、レスポンスには
// code と errorStage だけを含め、例外の description（ここではファイルパスやトークン風の文字列）を
// 漏らさないことを検証する。ローカルのパスや秘密情報をクライアントへ露出させないためのセキュリティ上の確認。
it('keeps local activation failures structured without exposing exception details', async () => {
  const { app, persistSettings } = setup();
  mocks.userInfo.mockRejectedValue(
    new SubscriptionOAuthError(
      'credentials_error',
      undefined,
      '/private/path/private-test-token',
      undefined,
      'credentials',
    ),
  );
  const response = await request(app).post(
    '/workspaces/secondary/auth/subscription',
  );
  expect(response.status).toBe(502);
  expect(response.body).toEqual({
    code: 'credentials_error',
    errorStage: 'credentials',
  });
  expect(persistSettings).not.toHaveBeenCalled();
});
// 【補足】会員種別 plus / pro は大文字小文字に関係なく受け付けることを検証する（実装は toLowerCase() で比較）。
it.each(['plus', 'pro', 'PLUS', 'Pro', 'pLuS'])(
  'accepts %s membership regardless of casing',
  async (member_type) => {
    const { app } = setup();
    mocks.userInfo.mockResolvedValue({ member_type });
    const response = await request(app).post(
      '/workspaces/secondary/auth/subscription',
    );
    expect(response.status).toBe(200);
  },
);
// 【補足】plus / pro 以外（free、lite、未知の将来プラン）は 403 で拒否し、設定保存も再読込もしないことを検証する。
// 未知のプランを許可側に倒さない（許可リスト方式）ことの確認でもある。
it.each(['free', 'lite', 'FREE', 'LITE', 'future-plan'])(
  'rejects %s membership before persisting',
  async (member_type) => {
    const { app, persistSettings, reloadModelProviders } = setup();
    mocks.userInfo.mockResolvedValue({ member_type });
    expect(
      (await request(app).post('/workspaces/secondary/auth/subscription'))
        .status,
    ).toBe(403);
    expect(persistSettings).not.toHaveBeenCalled();
    expect(reloadModelProviders).not.toHaveBeenCalled();
  },
);

// 【補足】クライアント側で特定モデル（例: Max 系）を前提にせず、サーバーが返したカタログの先頭モデル
// （未知の 'future-model' でも）をそのまま選んで保存することを検証する。
it('activates the server default without requiring Max', async () => {
  const { app, persistSettings } = setup();
  mocks.models.mockResolvedValue({ models: ['future-model'], cached: false });
  const response = await request(app).post(
    '/workspaces/secondary/auth/subscription',
  );
  expect(response.status).toBe(200);
  expect(response.body.modelId).toBe('future-model');
  expect(persistSettings.mock.calls[0][1]).toContainEqual({
    scope: SettingScope.Workspace,
    key: 'model.name',
    value: 'future-model',
  });
});
// 【補足】未信頼（trusted=false）のワークスペースは 403、未登録のワークスペース ID はエラーになり、
// どちらの場合も primary など別のランタイムへフォールバックして保存しないことを検証する。
// AGENTS.md の「ワークスペース指定ルートは解決したランタイムの外に出ない」規約に対応するテスト。
it('does not fall back for an unknown or untrusted workspace', async () => {
  const { app, persistSettings } = setup(false);
  expect(
    (
      await request(app)
        .post('/workspaces/secondary/auth/subscription')
        .send({ settingsScope: 'user' })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(app)
        .post('/workspaces/unknown/auth/subscription')
        .send({ settingsScope: 'user' })
    ).status,
  ).not.toBe(200);
  expect(persistSettings).not.toHaveBeenCalled();
  expect(mocks.userInfo).not.toHaveBeenCalled();
});
// 【補足】DEV 環境変数が無い通常運用で、ワークスペース設定の強制認証ポリシー（enforcedType='openai'）が
// 守られ auth_type_enforced になることを検証する。
it('respects enforced authentication policy without DEV', async () => {
  const { app, persistSettings } = setup();
  mocks.loadSettings.mockReturnValue({
    workspaceSettingsActive: true,
    merged: { security: { auth: { enforcedType: 'openai' } } },
  });
  expect(
    (await request(app).post('/workspaces/secondary/auth/subscription')).body
      .code,
  ).toBe('auth_type_enforced');
  expect(persistSettings).not.toHaveBeenCalled();
});
// 【補足】会員種別の問い合わせ中（await 中）に secondary の世代ガード（guard）または primary の世代ガード
// （primaryGuard）が閉じられた場合、await 後の assertActive() で打ち切られ 409 になり、設定を保存しないことを
// 検証する。ワークスペースの削除・再起動などで世代が切り替わった後に古いリクエストが書き込むのを防ぐため。
it.each(['guard', 'primaryGuard'] as const)(
  'does not persist after the %s closes during membership lookup',
  async (target) => {
    const ctx = setup();
    const { app, persistSettings } = ctx;
    mocks.userInfo.mockImplementation(async () => {
      ctx[target].close();
      return { member_type: 'pro' };
    });
    expect(
      (
        await request(app)
          .post('/workspaces/secondary/auth/subscription')
          .send({ settingsScope: 'provider' })
      ).status,
    ).toBe(409);
    expect(persistSettings).not.toHaveBeenCalled();
  },
);
// 【補足】ワークスペースランタイムの reloadModelProviders が返した状態（'failed' / 'deferred'）が
// レスポンスの runtimeSync.status にそのまま反映されることを検証する。
it.each(['failed', 'deferred'])(
  'preserves %s runtime sync status',
  async (status) => {
    const { app, reloadModelProviders } = setup();
    reloadModelProviders.mockResolvedValue({ status });
    const response = await request(app).post(
      '/workspaces/secondary/auth/subscription',
    );
    expect(response.body.runtimeSync.status).toBe(status);
  },
);

// 【補足】明示的なサインイン（有効化）では、既に保存済みのモデル（カタログに残っている 'qwen3.8-max' でも、
// 削除された 'removed-model' でも）を引き継がず、カタログ先頭のモデル 'qwen3.8-flash' を選んで保存することを検証する。
it.each(['qwen3.8-max', 'removed-model'])(
  'activates the first served model on explicit sign-in instead of the saved model %s',
  async (savedModel) => {
    const { app, persistSettings } = setup();
    mocks.models.mockResolvedValue({
      models: ['qwen3.8-flash', 'qwen3.8-max'],
      cached: false,
    });
    const project = {
      security: { auth: { selectedType: 'qwen-subscription' } },
      model: { name: savedModel },
    };
    mocks.loadSettings.mockReturnValue({
      isTrusted: true,
      workspaceSettingsActive: true,
      merged: project,
      workspace: { settings: project },
      user: { settings: { modelProviders: {} } },
    });
    const response = await request(app).post(
      '/workspaces/secondary/auth/subscription',
    );
    expect(response.status).toBe(200);
    expect(response.body.modelId).toBe('qwen3.8-flash');
    expect(persistSettings).toHaveBeenCalledWith(
      '/secondary',
      expect.arrayContaining([
        {
          scope: SettingScope.Workspace,
          key: 'model.name',
          value: 'qwen3.8-flash',
        },
      ]),
      expect.any(Function),
    );
  },
);
