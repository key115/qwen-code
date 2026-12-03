/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムプロバイダー（Custom Provider: ユーザーが baseUrl / API キーを設定した独自のモデルエンドポイント）を
// 実行時に使ってよいか（アクセス制御）と、その状態管理を Config（./config.ts）が正しく行うかを検証するテスト。
// 主な観点:
// - アクセスモード（customProviderAccessMode: 'local' / 'sdk' / 'disabled'）ごとの有効・無効と状態（getCustomProvidersState）
// - 複数セッション（Config）間で登録内容や認証情報が干渉しないこと、dispose 後に再有効化しないこと
// - 「セッションのアンカー」（そのセッションで使うモデル選択）を同期する synchronizeSessionModelProvider()（provider/session-model.ts）が、
//   待ち中にモデル・アカウント（identity）・セッションが変わったり中断されたりしたとき古い選択を送らないこと
// - アカウントで拒否されたモデルの扱い（保存済み設定なら既定モデルへフォールバック、CLI 明示指定ならエラー）
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, type ConfigParameters } from './config.js';
import { synchronizeSessionModelProvider } from '../provider/session-model.js';
import { CustomProviderAccessError } from './custom-provider-access.js';
import {
  mockListedModels,
  testListedModel,
} from '../test-utils/listed-model.js';

describe('Custom Providers runtime access', () => {
  // 【補足】identity: モデルリクエストの利用者識別子（アカウント）。テスト中に書き換えてアカウント切り替えを再現する。
  // params: 'gateway' という名前のカスタムプロバイダーと、そのモデル 'gateway/test-model' を使う基本設定。
  let identity: string;
  const configs: Config[] = [];
  const params: ConfigParameters = {
    loadedSettings: createEmptyLoadedSettings(),
    sessionId: 'custom-provider-gate',
    targetDir: '.',
    debugMode: false,
    model: 'gateway/test-model',
    cwd: '.',
    customProviderSettings: {
      gateway: {
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'secret',
        model: 'test-model',
      },
    },
  };

  // 【補足】基本設定に追加・上書きの設定（extra）を合成して Config を作るヘルパー。Partial<T> は「T の全プロパティを省略可能にした型」。
  // getModelRequestIdentity() は変数 identity を返すようにスパイで差し替える。
  function makeConfig(extra: Partial<ConfigParameters> = {}): Config {
    const config = new Config({ ...params, ...extra });
    vi.spyOn(config, 'getModelRequestIdentity').mockImplementation(
      () => identity,
    );
    configs.push(config);
    return config;
  }

  beforeEach(() => {
    identity = 'first-owner';
  });
  afterEach(async () => {
    for (const config of configs.splice(0)) await config.dispose();
    vi.restoreAllMocks();
  });

  // 【補足】アクセスモードが 'local'（ローカル CLI）または 'sdk'（SDK 経由）なら、カスタムプロバイダーが使用可能で状態は 'active' になることを確認する。
  it.each(['local', 'sdk'] as const)(
    'allows %s custom provider configuration',
    async (mode) => {
      const config = makeConfig({ customProviderAccessMode: mode });
      await config.initializeCustomProviders();
      expect(config.canUseCustomProviders()).toBe(true);
      expect(config.getCustomProvidersState().status).toBe('active');
    },
  );

  // 【補足】コンテキスト長の段階（context tiers）情報を持たないローカルのカスタムモデルでは、モデル一覧で宣言された
  // 最大入力トークン数（max_input_tokens: 128000）がそのまま実効コンテキストウィンドウになることを確認する。
  it('uses the declared window for a local model without context tiers', async () => {
    const config = makeConfig({
      customProviderSettings: {
        gateway: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: '',
          models: [
            {
              model: 'test-model',
              capabilities: {
                thinking: { modes: ['adaptive'], supportedEffortLevels: [] },
              },
            },
          ],
        },
      },
    });
    await config.initializeCustomProviders();
    const model = testListedModel('gateway/test-model', {
      source: 'custom',
      provider: 'gateway',
      max_input_tokens: 128000,
    });
    vi.spyOn(
      config.getModelProviderManager(),
      'getModelConfig',
    ).mockReturnValue(undefined);
    expect(config.getEffectiveContextWindow(model)).toBe(128000);
  });

  // 【補足】同じプロバイダー名を使う 2 つのセッションのうち、片方を dispose() しても、もう片方の登録内容（モデル定義・API キー・baseUrl）が
  // 消されたり書き換えられたりしないことを確認する（セッションごとに独立した「投影（projection）」を持つ）。
  it('does not remove another session projection or credentials when disposed', async () => {
    const first = makeConfig();
    const second = makeConfig({
      sessionId: 'second-session',
      customProviderSettings: {
        gateway: {
          baseUrl: 'https://second.example/v1',
          apiKey: 'second-secret',
          model: 'test-model',
        },
      },
    });
    await first.initializeCustomProviders();
    await second.initializeCustomProviders();
    const descriptor = second
      .getCustomProviderRegistry()
      .getModelDescriptor(params.model)!;
    await first.dispose();
    configs.splice(configs.indexOf(first), 1);
    expect(
      second.getCustomProviderRegistry().getModelDescriptor(params.model),
    ).toEqual(descriptor);
    expect(
      second.getCustomProviderRegistry().getProviderForModel(params.model),
    ).toMatchObject({
      apiKey: 'second-secret',
      baseUrl: 'https://second.example/v1',
    });
  });

  // 【補足】replaceCustomProviderSettings() でローカル設定を差し替えると即座に反映され、その後のアクセス確認（ensureCustomProvidersAccess）でも
  // 新しい内容が保たれること、空の設定に差し替えると 'not_configured'（未設定）になることを確認する。
  it('replaces local settings immediately and retains the new snapshot across refreshes', async () => {
    const config = makeConfig();
    await config.initializeCustomProviders();
    await config.replaceCustomProviderSettings({
      second: {
        baseUrl: 'https://second.example/v1',
        apiKey: 'new-secret',
        model: 'new-model',
        protocol: 'openai-responses',
      },
    });
    await config.ensureCustomProvidersAccess();
    expect(config.canUseCustomProviders()).toBe(true);
    expect(
      config
        .getCustomProviderRegistry()
        .getPublicModels()
        .map((model) => model.key),
    ).toEqual(['second/new-model']);
    await config.replaceCustomProviderSettings({});
    expect(config.getCustomProvidersState().status).toBe('not_configured');
  });

  // 【補足】アクセスモード 'disabled'（リモートワーカー上での実行など）では状態が inactive（理由: 'remote_worker'）のままで、
  // プロバイダーの公開情報は残るが API キーは空文字に伏せられることを確認する。
  it('keeps disabled runtimes inactive', async () => {
    const config = makeConfig({ customProviderAccessMode: 'disabled' });
    await config.initializeCustomProviders();
    expect(await config.ensureCustomProvidersAccess()).toBe(false);
    expect(config.getCustomProvidersState()).toEqual({
      status: 'inactive',
      reason: 'remote_worker',
    });
    expect(
      config.getCustomProviderRegistry().getPublicProviders(),
    ).toHaveLength(1);
    expect(
      config.getCustomProviderRegistry().getProviderForModel(params.model)
        ?.apiKey,
    ).toBe('');
  });

  // 【補足】無効化されたカスタムプロバイダーのモデルが保存済みの選択だった場合、黙って別モデルにフォールバックせず
  // CustomProviderAccessError（reason: 'denied'）で失敗し、モデルは変更しないことを確認する。
  it('rejects a disabled saved Custom Provider without silently falling back', async () => {
    const config = makeConfig({ customProviderAccessMode: 'disabled' });
    const manager = config.getModelProviderManager();
    await manager.start();
    manager.setMainModelKey(params.model);
    await config.initializeCustomProviders();
    await expect(
      config.reconcileModelWithListedModels({ modelsWereAwaited: true }),
    ).rejects.toMatchObject({
      name: 'CustomProviderAccessError',
      reason: 'denied',
    });
    expect(config.getModel()).toBe(params.model);
  });

  // 【補足】同じ名前（gateway/test-model）の従来の直接接続モデル（source: 'user'）がサーバー側に存在する場合、無効なカスタムプロバイダーが
  // それを覆い隠さず（shadowing しない）、同期時には従来のモデル（source: 'qoder'）として選択されることを確認する。
  it('does not shadow an existing direct-connection model with an inactive provider of the same name', async () => {
    const config = makeConfig({ customProviderAccessMode: 'disabled' });
    mockListedModels([
      testListedModel('gateway/test-model', {
        display_name: 'Legacy direct connection',
        source: 'user',
        provider: 'gateway',
        model: 'test-model',
        url: 'https://legacy.example/v1',
        max_input_tokens: 128000,
      }),
    ]);
    await config.initializeCustomProviders();
    expect(
      config.isConfiguredCustomProviderModelKey(
        params.model,
        await config.getModelProviderManager().getModel(params.model),
      ),
    ).toBe(false);
    const setMainModel = vi.spyOn(
      config.getModelProviderManager(),
      'setMainModel',
    );
    config.getModelProviderManager().setMainModelKey(params.model);
    await synchronizeSessionModelProvider(config);
    expect(setMainModel).toHaveBeenCalledWith(
      expect.objectContaining({ key: params.model, source: 'qoder' }),
      false,
    );
  });

  // 【補足】アンカー（セッションのモデル選択）の同期中、モデル一覧の取得待ちの間にモデル・アカウント・セッションのいずれかが変わったら、
  // 'Session model changed' で失敗し、古い選択を setMainModel() に送らないことを確認する。
  // resolveModels は一覧取得を任意のタイミングで完了させるための関数。Awaited<ReturnType<...>> は「関数の戻り値の Promise を剥がした型」。
  it.each(['model', 'identity', 'session'] as const)(
    'does not submit an anchor query after the session %s changes',
    async (target) => {
      const config = makeConfig();
      const manager = config.getModelProviderManager();
      let resolveModels!: (
        models: Awaited<ReturnType<typeof manager.listModels>>,
      ) => void;
      vi.spyOn(manager, 'listModels').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveModels = resolve;
          }),
      );
      const setMainModel = vi.spyOn(manager, 'setMainModel');
      const pending = synchronizeSessionModelProvider(config);
      if (target === 'model')
        vi.spyOn(config, 'getModel').mockReturnValue('auto');
      else if (target === 'identity') identity = 'next-account';
      else vi.spyOn(config, 'getSessionId').mockReturnValue('next-session');
      resolveModels([testListedModel(params.model)]);
      await expect(pending).rejects.toThrow('Session model changed');
      expect(setMainModel).not.toHaveBeenCalled();
    },
  );

  // 【補足】AbortController で同期を中断すると、中断理由で reject し、その後に一覧取得が完了しても選択を送らないことを確認する。
  // await Promise.resolve() でマイクロタスクを 1 回進め、遅れて走る処理が無いことを確かめている。
  it('does not submit an anchor after a pending query is cancelled', async () => {
    const config = makeConfig();
    const manager = config.getModelProviderManager();
    let resolveModels!: (
      models: Awaited<ReturnType<typeof manager.listModels>>,
    ) => void;
    vi.spyOn(manager, 'listModels').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveModels = resolve;
        }),
    );
    const setMainModel = vi.spyOn(manager, 'setMainModel');
    const controller = new AbortController();
    const pending = synchronizeSessionModelProvider(config, controller.signal);
    const reason = new Error('cancel selection');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    resolveModels([testListedModel(params.model)]);
    await Promise.resolve();
    expect(setMainModel).not.toHaveBeenCalled();
  });

  // 【補足】カスタムプロバイダーを設定していない（プラットフォームのモデルのみ）なら、QCS（リモート設定）を待たずに 'not_configured' になることを確認する。
  it('does not wait for QCS when only platform models are configured', async () => {
    const config = makeConfig({ customProviderSettings: undefined });
    await config.initializeCustomProviders();
    expect(config.getCustomProvidersState().status).toBe('not_configured');
  });

  // 【補足】選択中のモデルがプラットフォームのモデル（'auto'）でも、設定済みのカスタムプロバイダーは並行して有効化されることを確認する。
  it('activates providers alongside a selected platform model', async () => {
    const config = makeConfig({ model: 'auto' });
    await config.initializeCustomProviders();
    expect(config.getCustomProvidersState().status).toBe('active');
    expect(
      config.getCustomProviderRegistry().getPublicProviders(),
    ).toHaveLength(1);
  });

  // 【補足】保存済みの選択だったカスタムモデルがこのアカウントでは拒否（denied）される場合、一覧の既定モデル（'auto'）へフォールバックすることを確認する。
  it('falls back to the listed default when the saved Custom Provider model is denied for the account', async () => {
    const config = makeConfig();
    const manager = config.getModelProviderManager();
    await manager.start();
    manager.setMainModelKey(params.model);
    await config.initializeCustomProviders();
    const listed = [testListedModel('auto', { is_default: true })];
    vi.spyOn(manager, 'listModels').mockResolvedValue(listed);
    vi.spyOn(manager, 'getModelConfig').mockReturnValue(undefined);
    vi.spyOn(manager, 'getModel').mockImplementation(async (key) =>
      key === params.model
        ? Promise.reject(new CustomProviderAccessError('denied'))
        : listed.find((model) => model.key === key),
    );
    await config.reconcileModelWithListedModels({ modelsWereAwaited: true });
    expect(config.getModel()).toBe('auto');
  });

  // 【補足】一方、CLI で明示的に指定されたモデルが拒否された場合は、onInvalidCliModel: 'throw' に従い 'Invalid model' エラーで失敗する
  // （ユーザーの明示的な指定を黙って別モデルに変えない）ことを確認する。
  it('rejects an explicit CLI Custom Provider model denied for the account', async () => {
    const config = makeConfig({ modelSource: 'cli' });
    const manager = config.getModelProviderManager();
    await manager.start();
    manager.setMainModelKey(params.model);
    await config.initializeCustomProviders();
    vi.spyOn(manager, 'listModels').mockResolvedValue([
      testListedModel('auto', { is_default: true }),
    ]);
    vi.spyOn(manager, 'getModel').mockRejectedValue(
      new CustomProviderAccessError('denied'),
    );
    await expect(
      config.reconcileModelWithListedModels({
        modelsWereAwaited: true,
        onInvalidCliModel: 'throw',
      }),
    ).rejects.toThrow(/Invalid model/);
  });

  // 【補足】初期化の途中で dispose() された場合、後から初期化処理が再開しても有効化されない（破棄済みの Config が復活しない）ことを確認する。
  it('never activates after initialization resumes following disposal', async () => {
    const config = makeConfig();
    const pending = config.initializeCustomProviders();
    await config.dispose();
    configs.splice(configs.indexOf(config), 1);
    await pending;
    expect(
      config.getCustomProviderRegistry().getPublicProviders(),
    ).toHaveLength(0);
    expect(await config.ensureCustomProvidersAccess()).toBe(false);
  });
});
