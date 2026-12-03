/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 引数（--model）でカスタムプロバイダー（Custom Provider: ユーザーが baseUrl と API キーを設定した独自の
// OpenAI 互換エンドポイント）のモデルを明示指定して起動したときの Config（./config.ts）の振る舞いを検証するテスト。
// 設定ファイルには別のプラットフォームモデル（'gmodel'）が保存されている前提で、
// 1) 起動直後はまだ保存済みモデルのまま → モデル一覧の取得後（reconcileModelWithListedModels）に指定モデルへ切り替わる
// 2) その際に保存済み設定は書き換えない（CLI 指定はそのセッション限り）
// 3) アクセス確認の待ち中にモデルやセッションが変わったら、古い選択を適用しない（競合状態の防止）
// ことを確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import { BRAND_ENV_PREFIX } from './brand.js';
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import {
  mockListedModels,
  testListedModel,
} from '../test-utils/listed-model.js';

describe('explicit Custom Provider startup with a saved platform model', () => {
  // 【補足】customKeys は「<プロバイダー名>/<モデル名>」形式のカスタムモデルのキー。
  const configs: Config[] = [];
  const customKeys = ['alibaba/qwen3.8-max', 'gateway/qwen3.8-flash'];

  // 【補足】各テストの前に QWEN_MODEL 等のモデル指定環境変数を未設定にし、サーバーから返るモデル一覧（mockListedModels）を
  // 「プラットフォームのモデル 3 つ + source: 'custom' のカスタムモデル 2 つ」に差し替える。
  beforeEach(() => {
    vi.stubEnv(`${BRAND_ENV_PREFIX}MODEL`, undefined);
    mockListedModels([
      testListedModel('auto', { is_default: true }),
      testListedModel('gmodel'),
      testListedModel('qmodel_38max'),
      ...customKeys.map((key) =>
        testListedModel(key, { source: 'custom', provider: key.split('/')[0] }),
      ),
    ]);
  });

  afterEach(async () => {
    for (const config of configs.splice(0)) await config.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】Config を「保存済みモデル savedModel、CLI 指定モデル model（modelSource: 'cli'）」で作って起動するヘルパー。
  // 2 つのカスタムプロバイダー（alibaba / gateway）を設定し、設定サービスの resolve() が同じ設定を返すよう固定する。
  // モデルプロバイダー管理の開始とカスタムプロバイダーの初期化を行った時点では、まだ保存済みモデルのままであることも確認している。
  async function startup(model: string, savedModel = 'gmodel') {
    const loadedSettings = createEmptyLoadedSettings();
    loadedSettings.merged.model = {
      ...loadedSettings.merged.model,
      name: savedModel,
    };
    const config = new Config({
      loadedSettings,
      sessionId: 'explicit-custom-model-startup',
      targetDir: '.',
      cwd: '.',
      debugMode: false,
      model,
      modelSource: 'cli',
      customProviderSettings: {
        alibaba: {
          baseUrl: 'https://alibaba.example/v1',
          apiKey: 'test-secret',
        },
        gateway: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'test-secret',
          models: [{ model: 'qwen3.8-flash' }],
        },
      },
    });
    configs.push(config);
    vi.spyOn(config.getSettingsService(), 'resolve').mockReturnValue(
      loadedSettings,
    );
    await config.getModelProviderManager().start();
    await config.initializeCustomProviders();
    expect(config.getModel()).toBe(savedModel);
    return config;
  }

  // 【補足】一覧取得の完了後に照合（reconcile）すると CLI 指定のカスタムモデルが選ばれ、保存済み設定のモデル名は 'gmodel' のまま変わらないことを確認する。
  it.each(customKeys)(
    'selects %s without changing saved settings',
    async (model) => {
      const config = await startup(model);
      await config.reconcileModelWithListedModels({ modelsWereAwaited: true });
      expect(config.getModel()).toBe(model);
      expect(
        config.getSettingsService().resolve({ projectPath: '.' }).merged.model
          ?.name,
      ).toBe('gmodel');
    },
  );

  // 【補足】同じキーでもサーバー側で source: 'user'（Qoder 側で管理される BYOK＝Bring Your Own Key のモデル）として返る場合は、
  // ローカルのカスタムプロバイダー設定によるゲート（isConfiguredCustomProviderModelKey）の対象外として扱われることを確認する。
  it('keeps a Qoder-owned BYOK model outside the local configuration gate', async () => {
    const key = customKeys[1];
    mockListedModels([
      testListedModel('gmodel', { is_default: true }),
      testListedModel(key, {
        source: 'user',
        provider: 'gateway',
        model: 'qwen3.8-flash',
      }),
    ]);
    const config = await startup(key);
    await config.reconcileModelWithListedModels({ modelsWereAwaited: true });
    expect(config.getModel()).toBe(key);
    expect(
      config.isConfiguredCustomProviderModelKey(
        key,
        await config.getModelProviderManager().getModel(key),
      ),
    ).toBe(false);
  });

  // 【補足】「起動時の照合（startup）」または「モデル切り替え（switch）」の途中、カスタムプロバイダーへのアクセス確認（waitForCustomProviderAccess）を
  // 待っている間に、モデルが別のものに変わる（model）かセッション ID が変わる（session）と、待ち終わった後で古い選択を適用しないことを確認する。
  // 手順:
  // 1. waitForCustomProviderAccess を、finish() を呼ぶまで完了しない Promise に差し替える
  // 2. 照合または切り替えを開始し、待ち状態に入るまで vi.waitFor で待つ
  // 3. その間にモデルを 'gmodel' に変更、またはセッションを差し替える
  // 4. finish() で待ちを解除し、最終的なモデルが 'gmodel' のままで setMainModel が呼ばれないことを確認する
  // flatMap で [操作 × 対象] の 4 通りの組み合わせを生成し、テスト名の $operation / $target に埋め込んでいる。
  it.each(
    ['startup', 'switch'].flatMap((operation) =>
      ['model', 'session'].map((target) => ({ operation, target })),
    ),
  )(
    'does not apply a stale $operation after the $target changed during access validation',
    async ({ operation, target }) => {
      const config = await startup(customKeys[1]);
      let finish!: () => void;
      const wait = vi
        .spyOn(config, 'waitForCustomProviderAccess')
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
      const selectModel = vi.spyOn(
        config.getModelProviderManager(),
        'setMainModel',
      );
      const pending =
        operation === 'startup'
          ? config.reconcileModelWithListedModels({ modelsWereAwaited: true })
          : config.setModel(customKeys[1], false);
      await vi.waitFor(() => expect(wait).toHaveBeenCalled());
      if (target === 'model') await config.setModel('gmodel', true);
      else config.setSessionId('replacement-session');
      selectModel.mockClear();
      finish();
      await pending;
      expect(config.getModel()).toBe('gmodel');
      expect(selectModel).not.toHaveBeenCalled();
    },
  );
});
