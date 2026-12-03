/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-providers-status.ts の
//   - createWorkspaceProvidersStatusProvider（`qwen serve` がワークスペースの「モデルプロバイダー状態」＝
//     利用可能なモデル一覧・現在のモデル・承認モード・推論（reasoning / thinking）設定候補を返す関数を作る）
//   - listWorkspacePreferenceModels（モデル設定画面向けのカタログ行を作る）
// を検証するユニットテスト。実際の settings.json を一時ディレクトリ（QWEN_HOME）に書き、
// ../config/settings.ts の loadSettings 経由で読ませる「設定ファイルからの結合テスト」に近い形をとる。
// 主な観点: 現在モデルの判定（同じ ID で baseUrl 違いのルートの区別）、推論レベル（effort）候補の投影、
// 承認モードの正規化、認証情報（URL の user:pass@）の除去、設定ファイルを書き換えないこと、エラー時の扱い。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  loadSettings,
  resetHomeEnvBootstrapForTesting,
} from '../config/settings.js';
import {
  createWorkspaceProvidersStatusProvider,
  listWorkspacePreferenceModels,
} from './workspace-providers-status.js';
import { listModelConfigurations } from './model-configuration.js';

// 【補足】vi.hoisted() で作る共有状態。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、ファクトリから参照する値はこの形で定義する必要がある。
//   - throwModelsConfigError: true にすると ModelsConfig のコンストラクターが例外を投げる（エラー経路のテスト用）。
//   - modelsConfigErrorMessage: その例外メッセージ。認証情報入り URL を含め、応答から除去されるかを検証する。
//   - debugLogger: createDebugLogger の戻り値を差し替え、警告ログの呼び出しを検査する。
const coreMock = vi.hoisted(() => ({
  throwModelsConfigError: false,
  modelsConfigErrorMessage:
    'Failed loading provider https://user:secret@broken.example/v1',
  debugLogger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    isEnabled: vi.fn(() => false),
    warn: vi.fn(),
  },
}));

// 【補足】core パッケージを部分モックする。importOriginal で本物を取り込み、ModelsConfig をサブクラス化して
// 必要時だけ例外を投げるようにし、createDebugLogger だけ差し替える。それ以外は本物の実装を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  class TestModelsConfig extends actual.ModelsConfig {
    constructor(options: ConstructorParameters<typeof actual.ModelsConfig>[0]) {
      if (coreMock.throwModelsConfigError) {
        throw new Error(coreMock.modelsConfigErrorMessage);
      }
      super(options);
    }
  }
  return {
    ...actual,
    createDebugLogger: () => coreMock.debugLogger,
    ModelsConfig: TestModelsConfig,
  };
});

// 【補足】describe 名は createWorkspaceProvidersStatusProvider だが、同じ中核処理を共有する
// listWorkspacePreferenceModels のテストもこの中に含まれる。プロバイダー関数の呼び出し形式は
// provider(ワークスペースパス, ACP チャネルが生きているか) で、結果は providers / current / approvalMode / errors 等を持つ。
describe('createWorkspaceProvidersStatusProvider', () => {
  let tmpDir: string;
  let workspace: string;
  let qwenHome: string;
  const originalQwenHome = process.env['QWEN_HOME'];
  const originalQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  const originalSystemSettings = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
  const originalSystemDefaults = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];

  // 【補足】各テスト前に、ユーザー設定（QWEN_HOME）・ランタイムディレクトリ・システム設定／既定値のパスを
  // すべて一時ディレクトリ配下へ向け、開発者の実環境の設定が混入しないようにする。
  // resetHomeEnvBootstrapForTesting は QWEN_HOME 由来の初期化キャッシュを消し、新しい環境変数を反映させる。
  // afterEach で環境変数を元の値に戻して一時ディレクトリを削除する。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'providers-status-'));
    workspace = path.join(tmpDir, 'workspace');
    qwenHome = path.join(tmpDir, 'qwen-home');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(qwenHome, { recursive: true });
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = path.join(tmpDir, 'runtime');
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tmpDir,
      'system-settings.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tmpDir,
      'system-defaults.json',
    );
    coreMock.throwModelsConfigError = false;
    coreMock.modelsConfigErrorMessage =
      'Failed loading provider https://user:secret@broken.example/v1';
    coreMock.debugLogger.warn.mockClear();
    resetHomeEnvBootstrapForTesting();
  });

  afterEach(async () => {
    restoreEnv('QWEN_HOME', originalQwenHome);
    restoreEnv('QWEN_RUNTIME_DIR', originalQwenRuntimeDir);
    restoreEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', originalSystemSettings);
    restoreEnv('QWEN_CODE_SYSTEM_DEFAULTS_PATH', originalSystemDefaults);
    resetHomeEnvBootstrapForTesting();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】認証方式が openai でも、モデル定義に wireApi: 'responses' があれば実効的には
  // OpenAI Responses API（authType 'openai-responses'）として報告され、modelId もその認証方式付きになることを確認する。
  it('reports effective Responses routing for canonical OpenAI settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'same' },
      modelProviders: {
        openai: [
          {
            id: 'same',
            wireApi: 'responses',
            baseUrl: 'https://api.example/v1',
          },
        ],
      },
    });
    expect(await provider(workspace, false)).toMatchObject({
      current: {
        authType: 'openai-responses',
        modelId: 'same(openai-responses)',
      },
    });
  });

  // 【補足】モデル設定の「設定キー」（getModelPreferenceKey(認証方式, モデル ID, baseUrl)）が、
  // 実効的な baseUrl から作られることを 3 つの情報源で確認する:
  //   - auth settings: security.auth.baseUrl のみ → その URL
  //   - environment: 環境変数 OPENAI_BASE_URL があればそれが優先
  //   - explicit selection: model.baseUrl で明示選択されていればそれ
  // あわせて、baseUrl 未指定の定義は「暗黙の（implicit）」実効 URL でキー化され、
  // その行の contextLimit が定義の contextWindowSize を引き継ぐことも確認する。
  it.each([
    ['auth settings', undefined, undefined, 'https://settings.example/v1'],
    [
      'environment',
      'https://proxy.example/v1',
      undefined,
      'https://proxy.example/v1',
    ],
    [
      'explicit selection',
      'https://proxy.example/v1',
      'https://B.example/v1',
      'https://B.example/v1',
    ],
  ] as const)(
    'uses the effective preference key from %s',
    async (_source, proxy, selected, current) => {
      const endpoints = ['https://a.example/v1', 'https://B.example/v1'];
      const implicit = proxy ?? 'https://settings.example/v1';
      await writeUserSettings({
        $version: 4,
        security: {
          auth: {
            selectedType: 'openai',
            baseUrl: 'https://settings.example/v1',
          },
        },
        model: { name: 'shared', baseUrl: selected },
        modelProviders: {
          openai: [
            { id: 'shared', generationConfig: { contextWindowSize: 200000 } },
            ...endpoints.map((baseUrl) => ({ id: 'shared', baseUrl })),
            { id: 'another' },
          ],
        },
      });
      const rows = listWorkspacePreferenceModels(
        workspace,
        loadSettings(workspace, { skipLoadEnvironment: true }),
        { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: proxy },
      ).filter(({ authType }) => authType === 'openai');
      expect(
        rows.filter(({ isCurrent }) => isCurrent).map(({ key }) => key),
      ).toEqual([getModelPreferenceKey('openai', 'shared', current)]);
      expect(new Set(rows.map(({ key }) => key))).toEqual(
        new Set([
          ...[implicit, ...endpoints].map((url) =>
            getModelPreferenceKey('openai', 'shared', url),
          ),
          getModelPreferenceKey('openai', 'another', implicit),
        ]),
      );
      expect(
        rows.find(
          ({ key }) =>
            key === getModelPreferenceKey('openai', 'shared', implicit),
        )?.contextLimit,
      ).toBe(200000);
    },
  );

  // 【補足】security.auth.enforcedType（管理者が強制する認証方式）があれば、それ以外の認証方式のモデルは
  // カタログから除外されることを確認する。
  it('filters preference rows to the enforced authentication type', async () => {
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai', enforcedType: 'openai' } },
      model: { name: 'primary' },
      modelProviders: {
        openai: [{ id: 'primary' }],
        anthropic: [{ id: 'blocked', baseUrl: 'https://anthropic.example/v1' }],
      },
    });
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_API_KEY: 'test-key' },
    );
    expect(rows.map(({ authType, modelId }) => [authType, modelId])).toEqual([
      ['openai', 'primary'],
    ]);
  });

  // 【補足】baseUrl 未指定の定義（暗黙の実効 URL が環境変数から決まる）と、同じ URL を明示した定義が重なる場合、
  // 行は 1 つにまとまり、現在選択中の明示ルート側のメタデータ（name・contextLimit）が残ることを確認する。
  it('keeps current route metadata when an implicit endpoint matches an explicit one', async () => {
    const baseUrl = 'https://proxy.example/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared', baseUrl },
      modelProviders: {
        openai: [
          { id: 'shared', generationConfig: { contextWindowSize: 200000 } },
          {
            id: 'shared',
            name: 'Selected route',
            baseUrl,
            generationConfig: { contextWindowSize: 128000 },
          },
        ],
      },
    });
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_BASE_URL: baseUrl },
    ).filter(({ authType }) => authType === 'openai');
    expect(rows).toEqual([
      expect.objectContaining({
        key: getModelPreferenceKey('openai', 'shared', baseUrl),
        name: 'Selected route',
        isCurrent: true,
        contextLimit: 128000,
      }),
    ]);
  });

  // 【補足】モデル定義に登録されていない現在モデルでも、実効 baseUrl（ここでは環境変数）でキー化された
  // 「現在」行が 1 つ作られることを確認する（保存済みの古い model.baseUrl ではなく実効値を使う）。
  it('keys an unregistered current model by its effective endpoint', async () => {
    const baseUrl = 'https://proxy.example/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'unregistered', baseUrl: 'https://old.example/v1' },
    });
    const rows = listWorkspacePreferenceModels(
      workspace,
      loadSettings(workspace, { skipLoadEnvironment: true }),
      { OPENAI_API_KEY: 'test-key', OPENAI_BASE_URL: baseUrl },
    );
    expect(rows.filter(({ isCurrent }) => isCurrent)).toEqual([
      expect.objectContaining({
        key: getModelPreferenceKey('openai', 'unregistered', baseUrl),
        modelId: 'unregistered',
      }),
    ]);
  });

  // 【補足】baseUrl 省略（既定の OpenAI エンドポイントを暗黙に使う）定義と、既定 URL を明示した定義は
  // ./model-configuration.ts の listModelConfigurations では別の設定キーを持つ。プロバイダー状態側でも
  // 2 行として残り、それぞれの configurationKey が対応する設定のキーと一致し、baseUrl は実効値になることを確認する。
  it('aligns configuration keys for implicit and explicit default endpoints', async () => {
    const endpoint = 'https://api.openai.com/v1';
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared' },
      modelProviders: {
        openai: [
          { id: 'shared', name: 'Implicit default' },
          { id: 'shared', name: 'Explicit default', baseUrl: endpoint },
        ],
      },
    });
    const configurations = listModelConfigurations(
      loadSettings(workspace, { skipLoadEnvironment: true }),
    );
    expect(configurations).toHaveLength(2);
    expect(new Set(configurations.map((model) => model.key)).size).toBe(2);
    expect(configurations[0]?.baseUrl).toBeUndefined();
    expect(configurations[1]?.baseUrl).toBe(endpoint);
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const status = await provider(workspace, false);
    const models = status.providers
      .filter((entry) => entry.authType === 'openai')
      .flatMap((entry) => entry.models)
      .filter((model) => model.baseModelId === 'shared');
    expect(models).toHaveLength(2);
    for (const configuration of configurations) {
      expect(
        models.find((model) => model.name === configuration.name),
      ).toMatchObject({
        configurationKey: configuration.key,
        baseUrl: endpoint,
      });
    }
  });

  // 【補足】推論設定（capabilities.reasoning）の defaultEffort だけを部分指定したモデルや、同じ ID を異なる
  // baseUrl・既定 effort で定義した別名（alias）ルートで、それぞれの既定値が currentValue に反映され、
  // 'default' という曖昧な値を出さないことを確認する。不正な profile の定義も一覧から消さない（行を失わない）。
  it('previews partial defaults and exact alias routes without losing invalid rows', async () => {
    const reasoning = {
      profile: 'openai-effort',
      efforts: ['low', 'medium', 'high'],
    };
    await writeUserSettings({
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            capabilities: { reasoning: { defaultEffort: 'medium' } },
          },
          {
            id: 'alias',
            name: 'Medium alias',
            baseUrl: 'https://a.example/v1',
            capabilities: {
              reasoning: { ...reasoning, defaultEffort: 'medium' },
            },
          },
          {
            id: 'alias',
            name: 'High alias',
            baseUrl: 'https://b.example/v1',
            capabilities: {
              reasoning: { ...reasoning, defaultEffort: 'high' },
            },
          },
          {
            id: 'invalid-alias',
            capabilities: { reasoning: { profile: 'not-a-profile' } },
          },
        ],
      },
    });
    const status = await createWorkspaceProvidersStatusProvider({ env: {} })(
      workspace,
      false,
    );
    const models = status.providers.flatMap((provider) => provider.models);
    for (const [id, expected] of [
      ['qwen3.8-max', 'medium'],
      ['Medium alias', 'medium'],
      ['High alias', 'high'],
    ]) {
      const model = models.find(
        (model) => model.baseModelId === id || model.name === id,
      );
      expect(model?.configOptions).toMatchObject([{ currentValue: expected }]);
      expect(JSON.stringify(model?.configOptions)).not.toContain(
        '"value":"default"',
      );
    }
    expect(models.some((model) => model.baseModelId === 'invalid-alias')).toBe(
      true,
    );
  });

  // 【補足】generationConfig の samplingParams.model / extra_body.model でリクエスト時のモデル名を上書きしている場合、
  // 推論レベルの候補はその「最終的に送られるモデル」（deepseek-v4-pro）の能力に基づいて投影されることを確認する。
  // セッション未起動（cold）のワークスペース状態でも同じ結果になることが重要。
  it.each(['samplingParams', 'extra_body'] as const)(
    'projects DeepSeek controls for the final %s.model in cold workspace status',
    async (source) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'deepseek-v4.1-flash-1017', reasoningEffort: 'low' },
        modelProviders: {
          openai: [
            {
              id: 'deepseek-v4.1-flash-1017',
              baseUrl,
              generationConfig: { [source]: { model: 'deepseek-v4-pro' } },
            },
          ],
        },
      });
      const result = await provider(workspace, false);
      expect(result.initialized).toBe(true);
      expect(
        result.providers
          .flatMap((entry) => entry.models)
          .find((model) => model.baseModelId === 'deepseek-v4.1-flash-1017'),
      ).toMatchObject({
        baseModelId: 'deepseek-v4.1-flash-1017',
        configOptions: [
          {
            currentValue: 'high',
            options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
          },
        ],
      });
    },
  );

  // 【補足】上書き先モデル（deepseek-v4-pro）が複数定義されている場合、同じ baseUrl を持つ定義
  // （fastOnly でも）を最終ルートとして採用し、その推論設定（efforts: ['max']）が投影されることを確認する。
  it('uses the final DeepSeek route declaration in cold workspace status', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'deepseek-v4.1-flash-1017' },
      modelProviders: {
        openai: [
          {
            id: 'deepseek-v4.1-flash-1017',
            baseUrl,
            generationConfig: { extra_body: { model: 'deepseek-v4-pro' } },
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['low'],
                defaultEffort: 'low',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            fastOnly: true,
            baseUrl,
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['max'],
                defaultEffort: 'max',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            baseUrl: 'https://api.deepseek.com/v1',
            capabilities: {
              reasoning: {
                thinking: true,
                disableField: 'enable_thinking',
                efforts: ['low'],
                defaultEffort: 'low',
              },
            },
          },
        ],
      },
    });
    const result = await provider(workspace, false);
    expect(
      result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.baseModelId === 'deepseek-v4.1-flash-1017'),
    ).toMatchObject({
      baseModelId: 'deepseek-v4.1-flash-1017',
      configOptions: [
        { currentValue: 'max', options: [{ value: 'none' }, { value: 'max' }] },
      ],
    });
  });

  // 【補足】同じモデル ID（deepseek-v4-pro）が複数のエンドポイントで定義されている場合、ルートごとに
  // 区別された modelId（qwen-route:v1: で始まる不透明なルート ID）が割り当てられ、エンドポイント固有の推論候補が
  // 投影されることを確認する。明示的な reasoning 設定があればそれ、無ければ組み込みの DeepSeek 既定、
  // anthropic 経由のルートには推論候補を出さない（undefined）。現在選択中のルートだけが保存済み effort（low）を反映する。
  it('projects endpoint-specific DeepSeek controls for duplicate model routes', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'deepseek-v4-pro',
        baseUrl: 'https://api.deepseek.com/v1',
        reasoningEffort: 'low',
      },
      modelProviders: {
        openai: [
          {
            id: 'deepseek-v4-pro',
            name: 'Official',
            baseUrl: 'https://api.deepseek.com/v1',
            capabilities: {
              reasoning: {
                thinking: true,
                efforts: ['low', 'high', 'max'],
                defaultEffort: 'high',
                disableField: 'thinking',
              },
            },
          },
          {
            id: 'deepseek-v4-pro',
            name: 'MaaS',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          },
          {
            id: 'deepseek-v4-pro',
            name: 'Custom',
            baseUrl: 'https://custom.example/v1',
          },
        ],
        anthropic: [
          {
            id: 'deepseek-v4-pro',
            name: 'Anthropic',
            baseUrl: 'https://api.deepseek.com/anthropic',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const official = models.find((model) => model.name === 'Official');
    const maas = models.find((model) => model.name === 'MaaS');
    expect(official?.modelId).toMatch(/^qwen-route:v1:/);
    expect(maas?.modelId).toMatch(/^qwen-route:v1:/);
    expect(official?.configOptions).toMatchObject([
      {
        currentValue: 'low',
        options: [
          { value: 'none' },
          { value: 'low' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    ]);
    expect(maas?.configOptions).toMatchObject([
      {
        currentValue: 'high',
        options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
      },
    ]);
    expect(
      models.find((model) => model.name === 'Custom')?.configOptions,
    ).toMatchObject([
      {
        currentValue: 'high',
        options: [{ value: 'none' }, { value: 'high' }, { value: 'max' }],
      },
    ]);
    expect(
      models.find((model) => model.name === 'Anthropic')?.configOptions,
    ).toBeUndefined();
  });

  // 【補足】Qwen 系モデルを 2 つの MaaS エンドポイントで重複定義した場合、各ルートに段階的な推論レベル
  // （none / low / medium / xhigh）が投影され、currentValue が保存済みの low になることを確認する。
  it('projects tiered Qwen controls for duplicate model routes', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    const maasA =
      'https://llm-a.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    const maasB =
      'https://llm-b.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'qwen4-plus',
        baseUrl: maasA,
        reasoningEffort: 'low',
      },
      modelProviders: {
        openai: [
          { id: 'qwen4-plus', name: 'Qwen4 A', baseUrl: maasA },
          { id: 'qwen4-plus', name: 'Qwen4 B', baseUrl: maasB },
          {
            id: 'qwen-latest-series-invite-202610-m6',
            name: 'Invite A',
            baseUrl: maasA,
          },
          {
            id: 'qwen-latest-series-invite-202610-m6',
            name: 'Invite B',
            baseUrl: maasB,
          },
          { id: 'qwen3.8-max', name: 'Stable A', baseUrl: maasA },
          { id: 'qwen3.8-max', name: 'Stable B', baseUrl: maasB },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    // Only qwen4-max takes the qwen4-max ladder; other qwen4* routes (the
    // qwen4-plus fixtures here), the invitation-only previews, and the stable
    // family all keep the qwen3.8-max ladder (low/medium/xhigh).
    //
    // 日本語
    // qwen4-max の段階（ladder）を使うのは qwen4-max だけ。その他の qwen4* ルート（ここでの qwen4-plus）、
    // 招待制のプレビューモデル、安定版ファミリーはすべて qwen3.8-max の段階（low / medium / xhigh）のまま。
    const expectedLadders: Record<string, string[]> = {
      'Qwen4 A': ['none', 'low', 'medium', 'xhigh'],
      'Qwen4 B': ['none', 'low', 'medium', 'xhigh'],
      'Invite A': ['none', 'low', 'medium', 'xhigh'],
      'Invite B': ['none', 'low', 'medium', 'xhigh'],
      'Stable A': ['none', 'low', 'medium', 'xhigh'],
      'Stable B': ['none', 'low', 'medium', 'xhigh'],
    };
    for (const [name, ladder] of Object.entries(expectedLadders)) {
      const entry = models.find((model) => model.name === name);
      expect(entry?.modelId).toMatch(/^qwen-route:v1:/);
      expect(entry?.configOptions).toMatchObject([
        {
          currentValue: 'low',
          options: ladder.map((value) => ({ value })),
        },
      ]);
    }
  });

  // 【補足】DeepSeek の推論レベルの現在値が generationConfig のどこから決まるかを表形式で検証する
  // （列: baseUrl, generationConfig, 保存済み reasoningEffort, 期待する currentValue）:
  //   - reasoning.effort より extra_body.reasoning_effort が優先される
  //   - samplingParams.reasoning.effort も読まれる
  //   - extra_body.thinking.type='disabled' や enable_thinking=false は 'none'（推論オフ）
  //   - 保存済みの model.reasoningEffort があれば generationConfig より優先される
  // テスト名の %j は値を JSON として埋め込む書式指定子。
  it.each([
    [
      'https://api.deepseek.com/v1',
      { reasoning: { effort: 'low' } },
      undefined,
      'low',
    ],
    [
      'https://api.deepseek.com/v1',
      { reasoning: { effort: 'low' }, extra_body: { reasoning_effort: 'max' } },
      undefined,
      'max',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      { samplingParams: { reasoning: { effort: 'max' } } },
      undefined,
      'max',
    ],
    [
      'https://api.deepseek.com/v1',
      { extra_body: { thinking: { type: 'disabled' } } },
      undefined,
      'none',
    ],
    [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      { extra_body: { enable_thinking: false } },
      undefined,
      'none',
    ],
    [
      'https://api.deepseek.com/v1',
      {
        extra_body: { thinking: { type: 'disabled' }, reasoning_effort: 'low' },
      },
      'max',
      'max',
    ],
  ] as const)(
    'projects DeepSeek provider defaults from %s with %j and persisted %s',
    async (baseUrl, generationConfig, reasoningEffort, currentValue) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'deepseek-flash', reasoningEffort },
        modelProviders: {
          openai: [{ id: 'deepseek-flash', baseUrl, generationConfig }],
        },
      });
      const result = await provider(workspace, false);
      const model = result.providers
        .flatMap((entry) => entry.models)
        .find((entry) => entry.baseModelId === 'deepseek-flash');
      expect(model?.configOptions).toMatchObject([{ currentValue }]);
    },
  );

  // 【補足】保存済みモデル（qwen3.8-max）が定義に無い場合、認証方式ごとの代替（fallback）モデルを現在として
  // プレビューするが、settings.json は一切書き換えない（状態取得は副作用なしであるべき）ことを確認する。
  it('previews the auth fallback for a missing saved model without rewriting settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'qwen3.8-max' },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max-preview',
            name: '[Token Plan] preview',
            baseUrl: 'https://token-plan.example/v1',
            envKey: 'REPRO_PLAN_KEY',
          },
        ],
      },
    });
    const before = await fs.readFile(
      path.join(qwenHome, 'settings.json'),
      'utf8',
    );
    const result = await provider(workspace, false);
    expect(result.current).toMatchObject({
      authType: 'openai',
      modelId: 'qwen3.8-max-preview(openai)',
      baseUrl: 'https://token-plan.example/v1',
    });
    expect(
      result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.isCurrent)?.baseModelId,
    ).toBe('qwen3.8-max-preview');
    expect(
      await fs.readFile(path.join(qwenHome, 'settings.json'), 'utf8'),
    ).toBe(before);
  });

  // 【補足】定義に無いモデルでも、security.auth に apiKey と baseUrl が明示されていれば接続可能とみなし、
  // 代替モデルに切り替えずにそのモデル名を現在として保持することを確認する。
  it('preserves a missing model backed by explicit connection settings', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: {
        auth: {
          selectedType: 'openai',
          apiKey: 'manual-key',
          baseUrl: 'https://manual.example/v1',
        },
      },
      model: { name: 'manual-model' },
      modelProviders: { openai: [{ id: 'other-model' }] },
    });
    expect((await provider(workspace, false)).current?.modelId).toBe(
      'manual-model',
    );
  });

  // 【補足】プロバイダー関数は呼び出しごとに設定を読み直す（キャッシュしない）ことを確認する。
  // あわせて、baseUrl 内の認証情報（user:secret@）が応答のどこにも含まれないこと（秘密情報の除去）も検証する。
  it('reads fresh default model settings on every request', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-a' },
      modelProviders: {
        openai: [
          {
            id: 'model-a',
            name: 'Model A',
            baseUrl: 'https://user:secret@api-a.example/v1',
          },
          {
            id: 'model-b',
            name: 'Model B',
            baseUrl: 'https://api-b.example/v1',
          },
        ],
      },
    });

    const first = await provider(workspace, false);
    expect(first).toMatchObject({
      initialized: true,
      acpChannelLive: false,
      current: {
        authType: 'openai',
        modelId: 'model-a(openai)',
        baseUrl: 'https://api-a.example/v1',
      },
    });
    expect(JSON.stringify(first)).not.toContain('secret');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-b' },
      modelProviders: {
        openai: [
          { id: 'model-a', name: 'Model A' },
          { id: 'model-b', name: 'Model B' },
        ],
      },
    });

    const second = await provider(workspace, false);
    expect(second.current?.modelId).toBe('model-b(openai)');
  });

  // 【補足】contextWindowSize が 0 以下なら未設定扱いとし、tokenLimit による既定のコンテキスト長（正の値）を使うことを確認。
  it('treats a non-positive contextWindowSize as unset in the catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'model-zero' },
      modelProviders: {
        openai: [
          {
            id: 'model-zero',
            name: 'Model Zero',
            generationConfig: { contextWindowSize: 0 },
          },
          {
            id: 'model-big',
            name: 'Model Big',
            generationConfig: { contextWindowSize: 8192 },
          },
        ],
      },
    });

    const status = await provider(workspace, false);
    const models = status.providers.flatMap((entry) => entry.models);
    const zero = models.find((model) => model.baseModelId === 'model-zero');
    const big = models.find((model) => model.baseModelId === 'model-big');

    expect(zero?.contextLimit).toBeGreaterThan(0);
    expect(big?.contextLimit).toBe(8192);
  });

  // 【補足】以下 4 件は承認モード（tools.approvalMode: ツール実行時にユーザー確認を求めるかの設定）の検証:
  // 設定値をそのまま返す / 未設定なら 'auto' / 旧表記 'auto_edit' を 'auto-edit' に正規化 /
  // 未知の値（タイプミス）は警告ログを出して 'auto' に戻す。
  it('returns the workspace approval mode', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'yolo' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('yolo');
  });

  it('falls back to auto when no approval mode is configured', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({});

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto');
  });

  it('normalizes legacy workspace approval mode spelling', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'auto_edit' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto-edit');
  });

  it('warns and falls back for an unknown workspace approval mode', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      tools: { approvalMode: 'auto-edt' },
    });

    const result = await provider(workspace, false);

    expect(result.approvalMode).toBe('auto');
    expect(coreMock.debugLogger.warn).toHaveBeenCalledWith(
      '[workspace-providers-status] unrecognized approvalMode "auto-edt", falling back to auto',
    );
  });

  // 【補足】同じモデル ID が 2 つの baseUrl で定義されているとき、それぞれ異なるルート ID が割り当てられ、
  // 保存済みの model.baseUrl に一致する方だけが isCurrent=true になることを確認する。
  it('marks only the model matching persisted model.baseUrl as current', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://api-two.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared One',
            baseUrl: 'https://api-one.example/v1',
          },
          {
            id: 'shared-model',
            name: 'Shared Two',
            baseUrl: 'https://api-two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((p) => p.models);
    const first = models.find(
      (m) => m.baseUrl === 'https://api-one.example/v1',
    );
    const second = models.find(
      (m) => m.baseUrl === 'https://api-two.example/v1',
    );

    expect(first?.modelId).toMatch(/^qwen-route:v1:/);
    expect(second?.modelId).toMatch(/^qwen-route:v1:/);
    expect(first?.modelId).not.toBe(second?.modelId);
    expect(result.current?.modelId).toBe(second?.modelId);
    expect(first?.isCurrent).toBe(false);
    expect(second?.isCurrent).toBe(true);
  });

  // 【補足】保存済み model.baseUrl がどの定義とも一致しない場合、どの行も現在扱いにせず、
  // current には素のモデル ID と保存済み baseUrl をそのまま返すことを確認する（誤ったルートを選択済みと見せない）。
  it('does not mark a configured route for an unmatched explicit endpoint', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://outside.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared One',
            baseUrl: 'https://api-one.example/v1',
          },
          {
            id: 'shared-model',
            name: 'Shared Two',
            baseUrl: 'https://api-two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);

    expect(result.current?.modelId).toBe('shared-model');
    expect(result.current?.baseUrl).toBe('https://outside.example/v1');
    expect(models.every((model) => model.isCurrent === false)).toBe(true);
  });

  // 【補足】fastOnly（高速モデル専用）・voiceOnly（音声専用）の定義は、メインモデルの選択肢には出さないことを確認。
  it('filters fastOnly and voiceOnly models from the workspace provider catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      modelProviders: {
        openai: [
          { id: 'main-model', name: 'Main Model' },
          { id: 'fast-model', name: 'Fast Model', fastOnly: true },
          { id: 'voice-model', name: 'Voice Model', voiceOnly: true },
        ],
      },
    });

    const result = await provider(workspace, false);
    const modelIds = result.providers.flatMap((p) =>
      p.models.map((m) => m.modelId),
    );

    expect(modelIds).toContain('main-model(openai)');
    expect(modelIds).not.toContain('fast-model(openai)');
    expect(modelIds).not.toContain('voice-model(openai)');
  });

  // 【補足】組み込みの推論プロファイル（low / medium / xhigh、既定 xhigh）は ID が完全一致する qwen3.8-max にだけ適用し、
  // -preview / -latest のような派生名や他モデルには推論候補を出さない（前方一致で誤適用しない）ことを確認する。
  // _meta['qwenCode/reasoning'] はクライアント向けの補助情報（既定 effort と「思考必須」フラグ）。
  it('projects reasoning preview only for the exact stable qwen3.8-max model', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'qwen3.8-max' },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.8-max',
            name: 'Qwen 3.8 Max',
            generationConfig: { thinkingMandatory: true },
          },
          { id: 'qwen3.8-max-preview', name: 'Qwen 3.8 Max Preview' },
          { id: 'qwen3.8-max-latest', name: 'Qwen 3.8 Max Alias' },
          { id: 'qwen-plus', name: 'Qwen Plus' },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const stable = models.find((model) => model.baseModelId === 'qwen3.8-max');

    expect(stable?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: 'xhigh',
        options: [{ value: 'low' }, { value: 'medium' }, { value: 'xhigh' }],
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'xhigh',
            thinkingMandatory: true,
          },
        },
      },
    ]);
    expect(
      models
        .filter((model) => model !== stable)
        .every((model) => model.configOptions === undefined),
    ).toBe(true);
  });

  // 【補足】Kimi K3 系モデルは、独自の OpenAI 互換ゲートウェイ経由でもモデル名から推論能力を推定し、
  // low / high / max（既定 max、思考必須）の候補を投影することを確認する。
  it('projects Kimi K3 reasoning for a custom OpenAI-compatible route', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'kimi-k3.1-pro' },
      modelProviders: {
        openai: [
          {
            id: 'kimi-k3.1-pro',
            baseUrl: 'https://gateway.example.test/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const model = result.providers
      .flatMap((entry) => entry.models)
      .find((entry) => entry.baseModelId === 'kimi-k3.1-pro');

    expect(model?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: 'max',
        options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'max',
            thinkingMandatory: true,
          },
        },
      },
    ]);
  });

  // 【補足】OpenRouter 経由の K3 で、generationConfig に直接書かれた（raw な）reasoning_effort から現在値を決める規則を検証する:
  //   - samplingParams より extra_body が優先（後勝ち）
  //   - 最終値が null / 空文字のプレースホルダーなら既定 effort に戻る
  //   - 入れ子の reasoning.effort は reasoning_effort より優先
  //   - 思考必須モデルでは 'none'（オフ）は無効として既定に戻る
  //   - 完全な明示プロファイル（profile + efforts）があれば推定より優先し、thinkingMandatory を付けない
  it.each([
    {
      name: 'inferred K3 with a samplingParams effort',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: { samplingParams: { reasoning_effort: 'low' } },
      currentValue: 'low',
      defaultEffort: 'max',
    },
    {
      name: 'partial K3 with a winning extra_body effort',
      modelId: 'kimi-k3.1-pro',
      capabilities: { reasoning: { defaultEffort: 'high' } },
      generationConfig: {
        samplingParams: { reasoning_effort: 'high' },
        extra_body: { reasoning_effort: 'low' },
      },
      currentValue: 'low',
      defaultEffort: 'high',
    },
    {
      name: 'inferred K3 with a final null placeholder',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: { reasoning_effort: 'low' },
        extra_body: { reasoning_effort: null },
      },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'inferred K3 with a final empty placeholder',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: { reasoning_effort: 'low' },
        extra_body: { reasoning_effort: '' },
      },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'inferred K3 with an explicit nested effort',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: {
        samplingParams: {
          reasoning: { effort: 'high' },
          reasoning_effort: 'low',
        },
      },
      currentValue: 'high',
      defaultEffort: 'max',
    },
    {
      name: 'mandatory K3 with a raw off value',
      modelId: 'kimi-k3',
      capabilities: undefined,
      generationConfig: { extra_body: { reasoning_effort: 'none' } },
      currentValue: 'max',
      defaultEffort: 'max',
    },
    {
      name: 'K3 with a complete explicit profile',
      modelId: 'kimi-k3',
      capabilities: {
        reasoning: {
          profile: 'openai-reasoning',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
      },
      generationConfig: { extra_body: { reasoning_effort: 'low' } },
      currentValue: 'high',
      defaultEffort: 'high',
      completeProfile: true,
    },
  ])('projects the OpenRouter raw effort for $name', async (testCase) => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: testCase.modelId },
      modelProviders: {
        openai: [
          {
            id: testCase.modelId,
            baseUrl: 'https://openrouter.ai/api/v1',
            capabilities: testCase.capabilities,
            generationConfig: testCase.generationConfig,
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const model = result.providers
      .flatMap((entry) => entry.models)
      .find((entry) => entry.baseModelId === testCase.modelId);
    expect(model?.configOptions).toMatchObject([
      {
        id: 'reasoning_effort',
        currentValue: testCase.currentValue,
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: testCase.defaultEffort,
            ...('completeProfile' in testCase
              ? {}
              : { thinkingMandatory: true }),
          },
        },
      },
    ]);
  });

  // 【補足】保存済み reasoningEffort を qwen3.8-max の段階へ投影する規則: 候補内の値（medium / none）はそのまま、
  // 候補に無い上位値（max）は最上位の xhigh に丸め、思考必須（thinkingMandatory）なら 'none' を既定の xhigh に置き換える。
  it.each([
    {
      persisted: 'medium' as const,
      thinkingMandatory: false,
      currentValue: 'medium',
    },
    {
      persisted: 'none' as const,
      thinkingMandatory: false,
      currentValue: 'none',
    },
    {
      persisted: 'max' as const,
      thinkingMandatory: false,
      currentValue: 'xhigh',
    },
    {
      persisted: 'none' as const,
      thinkingMandatory: true,
      currentValue: 'xhigh',
    },
  ])(
    'projects persisted reasoning $persisted as $currentValue when mandatory=$thinkingMandatory',
    async ({ persisted, thinkingMandatory, currentValue }) => {
      const provider = createWorkspaceProvidersStatusProvider({ env: {} });
      await writeUserSettings({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'qwen3.8-max', reasoningEffort: persisted },
        modelProviders: {
          openai: [
            {
              id: 'qwen3.8-max',
              name: 'Qwen 3.8 Max',
              generationConfig: { thinkingMandatory },
            },
          ],
        },
      });

      const result = await provider(workspace, false);
      const stable = result.providers
        .flatMap((entry) => entry.models)
        .find((model) => model.baseModelId === 'qwen3.8-max');
      expect(stable?.configOptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'reasoning_effort',
            currentValue,
          }),
        ]),
      );
    },
  );

  // 【補足】セッション未起動（cold）時の GPT 系推論コントロールの投影を多数のケースで検証する。
  // _meta の enableValue / canEnable は「推論をオンに戻す操作ができるか、その際の値」をクライアントに伝える情報。
  // プロバイダー側で推論が無効化されている（reasoning: false や raw な off）場合は canEnable=false となる。
  // ユーザー側 model.generationConfig の raw 制限（reasoning_effort: 'none'）はプロバイダー既定の判定に影響しない。
  // 各ケースの最後で settings.json が書き換えられていないこと（読み取り専用であること）も確認する。
  it.each([
    {
      name: 'saved off with a native nested override',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: { extra_body: { reasoning: { effort: 'high' } } },
      currentValue: 'none',
      metadata: { enableValue: 'default' },
    },
    {
      name: 'raw off without a saved preference',
      model: 'gpt-5.5',
      generationConfig: { samplingParams: { reasoning_effort: 'none' } },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'OpenRouter raw on without a saved preference',
      model: 'gpt-5.4',
      baseUrl: 'https://openrouter.ai/api/v1',
      generationConfig: { samplingParams: { reasoning_effort: 'high' } },
      currentValue: 'high',
      metadata: { enableValue: 'default' },
    },
    {
      name: 'OpenRouter raw off with a saved tier',
      model: 'gpt-5.5',
      persisted: 'high',
      baseUrl: 'https://openrouter.ai/api/v1',
      generationConfig: { extra_body: { reasoning: { enabled: false } } },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'provider default disables the raw reset',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: {
        reasoning: false,
        extra_body: { reasoning: { effort: 'high' } },
      },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'provider defaults ignore top-level raw restrictions',
      model: 'gpt-5.5',
      persisted: 'none',
      generationConfig: {},
      currentValue: 'none',
      metadata: {},
    },
    {
      name: 'provider disabled default without a saved preference',
      model: 'gpt-5.5',
      generationConfig: {
        reasoning: false,
        extra_body: { reasoning: { effort: 'high' } },
      },
      currentValue: 'none',
      metadata: { canEnable: false },
    },
    {
      name: 'mandatory model removes raw off and uses its default tier',
      model: 'gpt-6-astra',
      persisted: 'high',
      generationConfig: { extra_body: { reasoning_effort: 'none' } },
      currentValue: 'medium',
      metadata: { enableValue: 'default', thinkingMandatory: true },
    },
  ])('projects cold reasoning controls: $name', async (testCase) => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      $version: 4,
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: testCase.model,
        reasoningEffort: testCase.persisted,
        generationConfig: { extra_body: { reasoning_effort: 'none' } },
      },
      modelProviders: {
        openai: [
          {
            id: testCase.model,
            baseUrl: testCase.baseUrl ?? 'https://api.openai.com/v1',
            generationConfig: testCase.generationConfig,
          },
        ],
      },
    });
    const settingsBefore = await fs.readFile(
      path.join(qwenHome, 'settings.json'),
      'utf8',
    );
    const result = await provider(workspace, false);
    const options = result.providers
      .flatMap((entry) => entry.models)
      .find((model) => model.baseModelId === testCase.model)?.configOptions;
    expect(options).toEqual([
      expect.objectContaining({
        id: 'reasoning_effort',
        currentValue: testCase.currentValue,
        _meta: {
          'qwenCode/reasoning': {
            defaultEffort: 'medium',
            ...testCase.metadata,
          },
        },
      }),
    ]);
    expect(
      await fs.readFile(path.join(qwenHome, 'settings.json'), 'utf8'),
    ).toBe(settingsBefore);
  });

  // 【補足】重複定義により不透明なルート ID（qwen-route:v1:...）になったモデルでも、段階的な推論定義（tiered manifest）を
  // 持たないモデル（qwen3.7-plus）には推論候補を出さないことを確認する。
  it('does not project reasoning preview onto opaque routes without a tiered manifest', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'qwen3.7-plus',
        baseUrl: 'https://one.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'qwen3.7-plus',
            name: 'Qwen 3.7 Plus One',
            baseUrl: 'https://one.example/v1',
          },
          {
            id: 'qwen3.7-plus',
            name: 'Qwen 3.7 Plus Two',
            baseUrl: 'https://two.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((entry) => entry.models);
    const routeModels = models.filter((model) =>
      model.modelId.startsWith('qwen-route:v1:'),
    );

    expect(routeModels).toHaveLength(2);
    expect(
      routeModels.every((model) => model.configOptions === undefined),
    ).toBe(true);
  });

  // 【補足】独自名のプロバイダー（idealab）を providerProtocol で 'openai' プロトコルに対応付けた場合、そのモデルは
  // openai 認証方式のグループに表示され、対応付けの無いプロバイダー（unmapped）のモデルは無視されることを確認する。
  it('reports custom providerProtocol models under their resolved auth type', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'custom-model',
        baseUrl: 'https://idealab.example/v1',
      },
      providerProtocol: { idealab: 'openai' },
      modelProviders: {
        idealab: [
          {
            id: 'custom-model',
            name: 'Idealab Current',
            baseUrl: 'https://idealab.example/v1',
          },
        ],
        unmapped: [{ id: 'ignored-model', name: 'Ignored Model' }],
      },
    });

    const result = await provider(workspace, false);
    const openaiProvider = result.providers.find(
      (p) => p.authType === 'openai',
    );

    expect(openaiProvider?.models).toMatchObject([
      {
        modelId: 'custom-model(openai)',
        baseModelId: 'custom-model',
        name: 'Idealab Current',
        baseUrl: 'https://idealab.example/v1',
        isCurrent: true,
      },
    ]);
    expect(openaiProvider?.current).toBe(true);
    expect(
      result.providers
        .flatMap((p) => p.models)
        .some((m) => m.modelId === 'ignored-model(openai)'),
    ).toBe(false);
  });

  // 【補足】保存済み baseUrl と定義の baseUrl が食い違うときの警告メッセージに含まれる URL から、認証情報
  // （空白やシングルクォートなど特殊文字を含むパスワードも）が除去されていることを確認する。
  it('sanitizes credentials from provider warning URLs', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'shared-model',
        baseUrl: 'https://user:sec ret@stale.example/v1',
      },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared Current',
            baseUrl: `https://user:cur'rent@current.example/v1`,
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const warning = result.errors?.[0]?.error;

    expect(warning).toContain('Persisted model.baseUrl');
    expect(warning).toContain('https://stale.example/v1');
    expect(warning).toContain('https://current.example/v1');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('sec ret');
    expect(JSON.stringify(result)).not.toContain(`cur'rent`);
  });

  // 【補足】baseUrl がどこからも解決されない場合、baseUrl 省略の定義を現在とし、baseUrl 付きの派生ルートは現在扱いにしない。
  it('does not mark baseUrl variants current when no baseUrl is resolved', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared-model' },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            name: 'Shared Default',
          },
          {
            id: 'shared-model',
            name: 'Shared Proxy',
            baseUrl: 'https://proxy.example/v1',
          },
        ],
      },
    });

    const result = await provider(workspace, false);
    const models = result.providers.flatMap((p) => p.models);
    const defaultModel = models.find((m) => m.name === 'Shared Default');

    expect(result.current?.modelId).toBe(defaultModel?.modelId);
    expect(defaultModel?.isCurrent).toBe(true);
    expect(
      models.find((m) => m.baseUrl === 'https://proxy.example/v1')?.isCurrent,
    ).toBe(false);
  });

  // 【補足】settings の model.name が無い場合、認証方式ごとの環境変数（openai なら OPENAI_MODEL）を現在モデルとして使う。
  it('uses the auth-specific env model when settings.model.name is absent', async () => {
    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_MODEL: 'env-model' },
    });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(result.current?.modelId).toBe('env-model(openai)');
    expect(
      result.providers
        .flatMap((p) => p.models)
        .find((m) => m.modelId === 'env-model(openai)')?.isCurrent,
    ).toBe(true);
  });

  // 【補足】env（実行時の環境変数スナップショット）が注入されている場合、ワークスペースの .env を読み込んで
  // デーモン全体の process.env を汚染しないことを確認する（他ワークスペースへ API キーが漏れるのを防ぐ）。
  it('does not load workspace env files into process.env when env is injected', async () => {
    const originalOpenaiApiKey = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    await fs.writeFile(path.join(workspace, '.env'), 'OPENAI_API_KEY=leak');
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });
    const provider = createWorkspaceProvidersStatusProvider({
      env: { OPENAI_MODEL: 'env-model', OPENAI_API_KEY: 'runtime-key' },
    });

    try {
      const result = await provider(workspace, false);

      expect(result.current?.modelId).toBe('env-model(openai)');
      expect(process.env['OPENAI_API_KEY']).toBeUndefined();
    } finally {
      restoreEnv('OPENAI_API_KEY', originalOpenaiApiKey);
    }
  });

  // 【補足】逆に env を注入しない場合は、従来どおりワークスペースの .env（OPENAI_MODEL）が反映されることを確認する。
  it('loads the workspace env when no runtime env snapshot is injected', async () => {
    const originalOpenaiModel = process.env['OPENAI_MODEL'];
    delete process.env['OPENAI_MODEL'];
    await fs.writeFile(path.join(workspace, '.env'), 'OPENAI_MODEL=env-model');
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'env-model', name: 'Env Model' }],
      },
    });
    const provider = createWorkspaceProvidersStatusProvider();

    try {
      const result = await provider(workspace, false);

      expect(result.current?.modelId).toBe('env-model(openai)');
    } finally {
      restoreEnv('OPENAI_MODEL', originalOpenaiModel);
    }
  });

  // 【補足】fastModel（補助タスク用の高速モデル）は値があるときだけ current.fastModelId に含め、空文字ならプロパティ自体を出さない。
  it('includes only non-empty fast model settings in current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'fast-model',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withFastModel = await provider(workspace, false);
    expect(withFastModel.current?.fastModelId).toBe('fast-model');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: '',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withEmptyFastModel = await provider(workspace, false);
    expect(withEmptyFastModel.current).not.toHaveProperty('fastModelId');
  });

  // 【補足】認証情報を含まないエンドポイント固定付きの fastModel 値（NUL 区切り）が改変されずにそのまま返ることを確認（Issue #12760 の回帰テスト）。
  it('passes a clean endpoint pin through registry-exact (#12760)', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    // What the CLI picker persists for a same-id endpoint pin: a clean,
    // credential-free suffix is published unchanged — the scrub path only
    // rewrites values that carry userinfo, query, or hash.
    //
    // 日本語
    // CLI のモデル選択画面が「同じ ID でエンドポイントを固定する（endpoint pin）」場合に保存する形式
    // （`認証方式:モデルID\0baseUrl`）。認証情報を含まないきれいな接尾辞はそのまま公開される。
    // 無害化処理が書き換えるのは userinfo（user:pass@）・クエリ・ハッシュを含む値だけ。
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'openai:shared-fast\0https://free-quota.example.com/v1',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const result = await provider(workspace, false);
    expect(result.current?.fastModelId).toBe(
      'openai:shared-fast\0https://free-quota.example.com/v1',
    );
  });

  // 【補足】visionModel（画像入力用モデル）も fastModel と同様、空文字なら current に含めない。
  it('includes only non-empty vision model settings in current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      visionModel: 'vision-model',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withVisionModel = await provider(workspace, false);
    expect(withVisionModel.current?.visionModelId).toBe('vision-model');

    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      visionModel: '',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const withEmptyVisionModel = await provider(workspace, false);
    expect(withEmptyVisionModel.current).not.toHaveProperty('visionModelId');
  });

  // 【補足】補助モデル（fast / vision）の選択子に含まれる URL の userinfo（API キー等）を除去して返すことを確認する。
  it('redacts userinfo from aux-model selector ids in the current selection', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'main-model' },
      fastModel: 'openai:fast\0https://user:sk-secret@fast.example/v1',
      visionModel: 'openai:vis\0https://user:sk-secret@vision.example/v1',
      modelProviders: {
        openai: [{ id: 'main-model', name: 'Main Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(JSON.stringify(result)).not.toContain('sk-secret');
    expect(result.current?.fastModelId).toBe(
      'openai:fast\0https://fast.example/v1',
    );
    expect(result.current?.visionModelId).toBe(
      'openai:vis\0https://vision.example/v1',
    );
  });

  // 【補足】CLI 引数（--model）だけで指定された実行時モデルは current には反映するが、設定ファイル由来の
  // カタログ（providers）には追加しないことを確認する。
  it('does not include runtime models in the workspace provider catalog', async () => {
    const provider = createWorkspaceProvidersStatusProvider({
      argv: { model: 'runtime-only-model' },
      env: { OPENAI_API_KEY: 'sk-test-key' },
    });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'registry-model', name: 'Registry Model' }],
      },
    });

    const result = await provider(workspace, false);

    expect(result.current?.modelId).toBe('runtime-only-model(openai)');
    expect(
      result.providers
        .flatMap((p) => p.models)
        .some((m) => m.modelId === 'runtime-only-model(openai)'),
    ).toBe(false);
  });

  // 【補足】モデル定義が不正（id が無い）でカタログ構築に失敗した場合、initialized=false・空の providers・
  // kind 'providers' のエラーを返し、例外で応答全体を失敗させないことを確認する。acpChannelLive は引数どおり true。
  it('does not report initialized when provider catalog construction fails', async () => {
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ name: 'Broken Model' }],
      },
    });

    const result = await provider(workspace, true);

    expect(result).toMatchObject({
      initialized: false,
      acpChannelLive: true,
      providers: [],
      errors: [
        {
          kind: 'providers',
          status: 'error',
        },
      ],
    });
  });

  // 【補足】ModelsConfig の生成が例外を投げた（coreMock で強制）場合、そのメッセージ中の URL の認証情報を除去して
  // 状態のエラーに含めること、listWorkspacePreferenceModels は無害化したメッセージで例外を投げ直すことを確認する。
  it('sanitizes credentials from provider construction errors', async () => {
    coreMock.throwModelsConfigError = true;
    coreMock.modelsConfigErrorMessage =
      'Failed loading provider https://user:sec ret@broken.example/v1';
    const provider = createWorkspaceProvidersStatusProvider({ env: {} });
    await writeUserSettings({
      security: { auth: { selectedType: 'openai' } },
      modelProviders: {
        openai: [{ id: 'model-a', name: 'Model A' }],
      },
    });

    const result = await provider(workspace, true);

    expect(JSON.stringify(result)).toContain('https://broken.example/v1');
    expect(JSON.stringify(result)).not.toContain('sec ret');
    expect(result.initialized).toBe(false);
    expect(() =>
      listWorkspacePreferenceModels(
        workspace,
        loadSettings(workspace, { skipLoadEnvironment: true }),
        {},
      ),
    ).toThrow(
      'Unable to resolve model catalog: Failed loading provider https://broken.example/v1',
    );
  });

  // 【補足】ユーザー設定ファイル（QWEN_HOME/settings.json）を丸ごと書き換えるヘルパー。
  async function writeUserSettings(settings: Record<string, unknown>) {
    await fs.writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify(settings),
      'utf8',
    );
  }
});

// 【補足】環境変数を元の値に戻す。元が未定義なら delete する（undefined を代入すると文字列 "undefined" になるため）。
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
