/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type RequestListener } from 'node:http';
import { inspect } from 'node:util';
import {
  resolveEnvVarsInObject,
  type LoadedSettings,
  type SettingsService,
} from '@qwen-code/resource';
import type { Config } from '../../config/config.js';
import { Storage } from '../../config/storage.js';
import { CustomProviderRegistry } from './registry.js';
import { runLogger } from '../../utils/runLogger.js';
import { CUSTOM_MODEL_PROVIDER_CONFIG_ERROR } from '../impl/customModelProviderConfigCommon.js';
import {
  CustomProviderManager,
  type CustomModelProviderProtocol,
} from './customProviderManager.js';

// 【補足】このファイルの役割: customProviderManager.ts の CustomProviderManager のテスト。
// CustomProviderManager は、カスタムプロバイダー設定（ユーザー設定 settings.json の providers セクション）に対する
// CRUD（create / update / delete / list）、モデル単位の編集（getModelEdit / updateModel / deleteModel）、
// モデルごとの生成設定（setModelPreferences）、保存前の接続チェック（check）を担当する。
// config/config.ts の getCustomProviderManager() から取得され、UI（モデル設定画面など）から呼ばれる。
// テストの基本方針:
//   - 実ファイルの代わりに createHarness() のメモリ上の「ディスク」を使い、書き込み結果を h.disk() で確認する
//   - check() は 127.0.0.1 のローカル HTTP サーバーへ実際に送信し、各プロトコルの実リクエストを検証する
//   - runLogger をスパイし、ログ（JSON 形式）に API キーなどの秘密情報が出ないことを繰り返し確認する
//   - 「セッションのスナップショット（getLoadedSettings）を書き換えない・再読込しない」ことを多くのテストで確認する

// 【補足】Record<K, V> は Java の Map<K, V> に近い「キー→値」のオブジェクト型。
type ProviderMap = Record<string, Record<string, unknown>>;
type OverrideScope = 'project' | 'local' | 'flag';
type SettingsRoot = Record<string, unknown> & { providers?: ProviderMap };

/**
 * 内存版 user settings：`mutate` 语义与 SettingsService 的 user source 一致，
 * 会话快照只在 `reloadModelConfigFromDisk` 时刷新。
 *
 * 日本語
 * メモリ上のユーザー設定（user settings）。`mutate` の意味は SettingsService の user source と同じで、
 * セッションのスナップショットは `reloadModelConfigFromDisk` を呼んだときだけ更新される。
 *
 * 【補足】返す主な要素:
 *  - disk: 「ディスク上の settings.json」を表す変数。source.read / mutate はここを読み書きする
 *  - source.mutate: 変更関数を受け取り、コピーに適用して true が返れば確定する（トランザクション風の書き込み）
 *  - snapshot()/loaded: セッションが起動時に読み込んだ設定のスナップショット（project/local/flag の上書きも合成）
 *  - settingsService: peekUserSettingsSource() で上記 source を返すモック（sourceAvailable=false なら undefined）
 *  - config: Config のうちテストで使うメソッドだけを持つ偽オブジェクト（as unknown as Config で型を合わせる）
 *  - writeDisk: 別プロセス等の「他の書き手」がファイルを書き換えた状況を再現する
 */
function createHarness(initial: SettingsRoot = {}) {
  let disk: SettingsRoot = structuredClone(initial);
  const overrides: Record<OverrideScope, ProviderMap> = {
    project: {},
    local: {},
    flag: {},
  };
  const state = {
    readOnly: false,
    sourceAvailable: true,
    accessMode: 'local' as 'sdk' | 'local' | 'disabled',
  };
  const snapshot = (): LoadedSettings => {
    const user = resolveEnvVarsInObject(structuredClone(disk)) as SettingsRoot;
    return {
      user: {
        settings: user,
        get readOnly() {
          return state.readOnly;
        },
      },
      project: { settings: { providers: overrides.project } },
      local: { settings: { providers: overrides.local } },
      flag: { settings: { providers: overrides.flag } },
      isTrusted: true,
      errors: [],
      merged: {
        providers: {
          ...user.providers,
          ...overrides.project,
          ...overrides.local,
          ...overrides.flag,
        },
      },
    } as unknown as LoadedSettings;
  };
  let loaded = snapshot();
  const source = {
    read: vi.fn(() => JSON.stringify(disk)),
    invalidate: vi.fn(),
    mutate: vi.fn((mutation: (value: Record<string, unknown>) => boolean) => {
      const next = structuredClone(disk);
      if (mutation(next)) disk = next;
    }),
  };
  const settingsService = {
    peekUserSettingsSource: vi.fn(() =>
      state.sourceAvailable ? source : undefined,
    ),
  };
  const manager = new CustomProviderManager(
    settingsService as unknown as SettingsService,
  );
  const registry = new CustomProviderRegistry();
  const config = {
    getCustomProviderManager: () => manager,
    getLoadedSettings: () => loaded,
    getSettingsService: () => settingsService,
    reloadModelConfigFromDisk: vi.fn(async () => {
      loaded = snapshot();
    }),
    ensureCustomProvidersAccess: vi.fn(async () => true),
    getCustomProviderAccessMode: () => state.accessMode,
    getCustomProviderRegistry: () => registry,
    replaceCustomProviderSettings: vi.fn(async (providers: unknown) => {
      registry.replace(providers);
      return { status: 'active' };
    }),
    getModelProviderManager: () => ({ getModel: async () => undefined }),
  };
  return {
    config,
    asConfig: config as unknown as Config,
    source,
    settingsService,
    manager,
    registry,
    overrides,
    state,
    disk: () => disk,
    /** 模拟另一个写者：只改盘面，不刷新会话快照。 （訳）別の書き手を模擬する: ディスクだけを変更し、セッションのスナップショットは更新しない。 */
    writeDisk: (value: SettingsRoot) => {
      disk = structuredClone(value);
    },
  };
}

// 【補足】runLogger の指定レベルに出力されたログのうち、'[custom-provider] {...}' 形式の行を JSON として取り出す。
// ログ内容（request_id, result, stage 等）の検証や、秘密情報が含まれていないかの確認に使う。
function loggedEntries(level: 'log' | 'warn' | 'error') {
  return vi
    .mocked(runLogger[level])
    .mock.calls.map(([line]) => String(line))
    .filter((line) => line.startsWith('[custom-provider] {'))
    .map((line) => JSON.parse(line.slice('[custom-provider] '.length)));
}

const gatewayInput = {
  providerId: 'gateway',
  baseUrl: 'https://gateway.example/v1',
  apiKey: 'private-test-credential',
  model: 'model-1',
};

// 【補足】endpoint() で起動したテスト用 HTTP サーバー。afterEach でまとめて閉じる。
const servers: Server[] = [];

// 【補足】任意のハンドラーでローカル HTTP サーバーを起動し、baseUrl（http://127.0.0.1:<port>/v1）を返す。
async function endpoint(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
}

// 【補足】各プロトコル（openai / openai-responses / anthropic / gemini）で「OK」と正常終了する
// SSE（Server-Sent Events）応答本文を組み立てる。'data: <JSON>\n\n' を並べた形式。
function completion(protocol: CustomModelProviderProtocol): string {
  const frames: Record<CustomModelProviderProtocol, unknown[]> = {
    openai: [
      {
        id: 'reply',
        choices: [
          { index: 0, delta: { content: 'OK' }, finish_reason: 'stop' },
        ],
      },
    ],
    'openai-responses': [
      {
        type: 'response.created',
        response: { id: 'reply', model: 'vendor/model' },
      },
      { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
      { type: 'response.completed', response: { status: 'completed' } },
    ],
    anthropic: [
      {
        type: 'message_start',
        message: {
          id: 'reply',
          model: 'vendor/model',
          role: 'assistant',
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'OK' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ],
    gemini: [
      {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'OK' }] },
            finishReason: 'STOP',
          },
        ],
      },
    ],
  };
  return frames[protocol]
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join('');
}

// 【補足】常に正常な応答を返すサーバーを起動するショートカット。
async function successfulEndpoint(
  protocol: CustomModelProviderProtocol = 'openai',
) {
  return endpoint((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(completion(protocol));
  });
}

describe('CustomProviderManager', () => {
  // 【補足】setModelPreferences() の基本動作:
  //   1. maxTokens を保存すると model.preferences['gateway/model-1'] に追記され、既存の temperature 等や
  //      他モデルの設定は保たれる
  //   2. maxTokens: null で削除できる。新しいマネージャー（再起動相当）からでも削除でき、2 回目の削除も問題ない（冪等）
  //   3. providers セクション（プロバイダー定義）は一切変わらない
  it('saves and clears output preferences without changing defaults or other model preferences', async () => {
    const h = createHarness({
      model: {
        preferences: {
          'gateway/model-1': { temperature: 0.3, contextWindow: 128000 },
          'gateway/other': { maxTokens: 5555 },
        },
      },
    });
    await h.manager.create({
      ...gatewayInput,
      models: [
        { model: 'model-1', maxOutputTokens: 8192 },
        { model: 'other', maxOutputTokens: 4096 },
      ],
    });
    const providers = structuredClone(h.disk().providers);
    await h.manager.setModelPreferences({
      providerId: 'gateway',
      model: 'model-1',
      preferences: { maxTokens: 24576 },
    });
    expect(h.disk()['model']).toEqual({
      preferences: {
        'gateway/model-1': {
          temperature: 0.3,
          contextWindow: 128000,
          maxTokens: 24576,
        },
        'gateway/other': { maxTokens: 5555 },
      },
    });
    const reloaded = new CustomProviderManager(
      h.settingsService as unknown as SettingsService,
    );
    await reloaded.setModelPreferences({
      providerId: 'gateway',
      model: 'model-1',
      preferences: { maxTokens: null },
    });
    await reloaded.setModelPreferences({
      providerId: 'gateway',
      model: 'model-1',
      preferences: { maxTokens: null },
    });
    expect(h.disk()['model']).toEqual({
      preferences: {
        'gateway/model-1': { temperature: 0.3, contextWindow: 128000 },
        'gateway/other': { maxTokens: 5555 },
      },
    });
    expect(h.disk().providers).toEqual(providers);
  });

  // 【補足】maxTokens は正の整数のみ有効。0・負数・小数・文字列・NaN・Infinity は invalid エラーで、ディスクは変更されない。
  it.each([0, -1, 1.5, '100', NaN, Infinity])(
    'rejects invalid maxTokens %s without persisting',
    async (maxTokens) => {
      const h = createHarness();
      await h.manager.create(gatewayInput);
      const before = structuredClone(h.disk());
      await expect(
        h.manager.setModelPreferences({
          providerId: 'gateway',
          model: 'model-1',
          preferences: { maxTokens },
        }),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      });
      expect(h.disk()).toEqual(before);
    },
  );

  // 【補足】preferences が空 / maxTokens が undefined の場合は「変更なし」で、書き込み（mutate）自体が発生しない。
  // preferences 自体が不正な型、未対応のフィールド（temperature）を含む、トップレベルに maxTokens を置く、
  // といった呼び出しはすべて invalid エラーになる。
  it('keeps saved maxTokens when omitted and rejects unsupported preference fields', async () => {
    const h = createHarness();
    await h.manager.create(gatewayInput);
    await h.manager.setModelPreferences({
      providerId: 'gateway',
      model: 'model-1',
      preferences: { maxTokens: 24576 },
    });
    const before = structuredClone(h.disk());
    const mutations = h.source.mutate.mock.calls.length;
    for (const preferences of [{}, { maxTokens: undefined }]) {
      await h.manager.setModelPreferences({
        providerId: 'gateway',
        model: 'model-1',
        preferences,
      });
    }
    for (const preferences of [
      undefined,
      null,
      [],
      { temperature: 0.5 },
      { maxTokens: null, temperature: 0.5 },
    ]) {
      await expect(
        h.manager.setModelPreferences({
          providerId: 'gateway',
          model: 'model-1',
          preferences,
        }),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      });
    }
    await expect(
      h.manager.setModelPreferences({
        providerId: 'gateway',
        model: 'model-1',
        maxTokens: 12345,
        preferences: {},
      }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
    });
    expect(h.disk()).toEqual(before);
    expect(h.source.mutate.mock.calls.length).toBe(mutations);
  });

  // 【補足】組み込みのアカウント系プロバイダー（qoder / qwen-subscription）にはこの API で設定を書けない。
  it.each(['qoder', 'qwen-subscription'])(
    'rejects the account provider %s',
    async (providerId) => {
      const h = createHarness();
      await expect(
        h.manager.setModelPreferences({
          providerId,
          model: 'm',
          preferences: { maxTokens: 100 },
        }),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      });
      expect(h.disk()).toEqual({});
    },
  );

  // 【補足】存在しないプロバイダー／モデルは notFound。ディスク書き込みが失敗した（'disk full' を投げる）場合は
  // persistFailed エラーになり、ディスク内容は変わらないこと。
  it('rejects unknown models and reports preference persistence failure', async () => {
    const h = createHarness();
    await h.manager.create(gatewayInput);
    for (const [providerId, model] of [
      ['missing', 'model-1'],
      ['gateway', 'missing'],
    ]) {
      await expect(
        h.manager.setModelPreferences({
          providerId,
          model,
          preferences: { maxTokens: 100 },
        }),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.notFound,
      });
    }
    const before = structuredClone(h.disk());
    h.source.mutate.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(
      h.manager.setModelPreferences({
        providerId: 'gateway',
        model: 'model-1',
        preferences: { maxTokens: 100 },
      }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed,
    });
    expect(h.disk()).toEqual(before);
  });

  // 【補足】各テストの前に runLogger の出力を握りつぶす（実際には出力せず、呼び出し記録だけ残す）。
  // afterEach では偽タイマー・スパイ・環境変数スタブを元に戻し、起動したサーバーを全て閉じる。
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(runLogger, level).mockImplementation(() => {});
    }
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  // 【補足】getModelEdit() はセッションのレジストリ（registry は空のまま）ではなく、設定ソースを直接読んで
  // 編集用データを返すこと。API キーそのものは返さず hasApiKey: true だけを返す（UI に秘密を渡さない）。
  it('reads a model edit directly from the shared source without a session registry', () => {
    const h = createHarness({
      providers: {
        gateway: {
          baseUrl: 'https://gateway.example',
          apiKey: 'private-key',
          model: 'vendor/model',
        },
      },
    });
    const edit = h.manager.getModelEdit('gateway/vendor/model');
    expect(edit).toMatchObject({
      providerId: 'gateway',
      modelKey: 'gateway/vendor/model',
      hasApiKey: true,
    });
    expect(JSON.stringify(edit)).not.toContain('private-key');
    expect(h.registry.getPublicModels()).toEqual([]);
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
  });

  // 【補足】updateModel() でモデル能力を編集しても、次の値が失われないこと:
  //   - '${LOCAL_EDIT_KEY}' のような環境変数参照の apiKey（展開後の値で上書きしない）
  //   - firstPayloadTimeoutMs、anthropic 設定、maxTokensField などの UI に出ない詳細設定
  //   - 無関係な設定（theme）
  // 最後に、古い original（編集前のリビジョン）で再度更新しようとすると accessDenied になる。
  // これは楽観的ロック（optimistic locking）: getModelEdit() 時の revision（設定内容のハッシュ）と
  // 書き込み時の内容が一致しなければ「他で変更された」とみなして拒否する。
  it('edits capabilities without losing credentials or advanced provider settings', async () => {
    const provider = {
      baseUrl: 'https://gateway.example/v1',
      protocol: 'anthropic' as const,
      anthropic: { version: '2023-06-01', betas: ['old-beta'] },
      apiKey: '${LOCAL_EDIT_KEY}',
      firstPayloadTimeoutMs: 12345,
      model: 'model',
      models: [
        { model: 'model', maxTokensField: 'max_completion_tokens' as const },
      ],
    };
    vi.stubEnv('LOCAL_EDIT_KEY', 'resolved-secret');
    const h = createHarness({
      providers: { gateway: provider },
      theme: 'keep',
    });
    h.registry.replace({ gateway: { ...provider, apiKey: 'resolved-secret' } });

    const original = h.manager.getModelEdit('gateway/model')!;
    expect(original).toBeDefined();
    expect(JSON.stringify(original)).not.toContain('LOCAL_EDIT_KEY');
    expect(JSON.stringify(original)).not.toContain('resolved-secret');

    await h.manager.updateModel(original, {
      baseUrl: original.baseUrl,
      model: {
        ...original.model,
        contextWindow: 256000,
        capabilities: {
          ...original.model.capabilities,
          vision: true,
          thinking: {
            modes: ['enabled'],
            requiresBudgetForEnabled: false,
            supportedEffortLevels: ['low', 'high'],
          },
        },
      },
    });

    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
    expect(h.disk().providers?.['gateway']).toMatchObject({
      apiKey: '${LOCAL_EDIT_KEY}',
      firstPayloadTimeoutMs: 12345,
      anthropic: { version: '2023-06-01', betas: ['old-beta'] },
      models: [
        {
          model: 'model',
          contextWindow: 256000,
          maxTokensField: 'max_completion_tokens',
        },
      ],
    });
    expect(h.disk()['theme']).toBe('keep');
    expect(h.manager.getModelEdit('gateway/model')?.model).toMatchObject({
      contextWindow: 256000,
      capabilities: {
        vision: true,
        thinking: { supportedEffortLevels: ['low', 'high'] },
      },
    });
    await expect(
      h.manager.updateModel(original, {
        baseUrl: original.baseUrl,
        model: original.model,
      }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
    });
  });

  // 【補足】単一モデルのプロバイダーを deleteModel() で削除すると、そのプロバイダー定義ごと消え、他の設定は残る。
  it('deletes a single-model configuration without changing unrelated settings', async () => {
    const h = createHarness({
      theme: 'keep',
      providers: {
        gateway: {
          baseUrl: 'https://gateway.example',
          apiKey: '',
          model: 'vendor/model',
        },
      },
    });
    await h.manager.deleteModel('gateway/vendor/model');
    expect(h.disk()).toEqual({ theme: 'keep', providers: {} });
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
  });

  // 【補足】競合状態（race condition）のテスト。UI で編集データを取得した後、書き込みトランザクションが走る直前に
  // 別の書き手がファイルを変更した場合（baseUrl 変更 / モデル追加で複数モデル化 / プロバイダー削除）、
  // セッションの古いスナップショットではなく「トランザクション内の最新値」で検証して accessDenied にすること。
  // 他の書き手の変更は上書きされずにそのまま残り、セッションの再読込や登録の差し替えも起きない。
  it.each(['edit', 'delete-shared', 'delete-removed'] as const)(
    'validates the latest transaction value while the session is stale (%s)',
    async (operation) => {
      const provider = {
        baseUrl: 'https://gateway.example',
        apiKey: '',
        model: 'model',
      };
      const h = createHarness({ providers: { gateway: provider } });
      h.registry.replace({ gateway: provider });
      const loaded = h.config.getLoadedSettings();
      const original = h.manager.getModelEdit('gateway/model')!;
      const latest: SettingsRoot = {
        providers:
          operation === 'delete-removed'
            ? {}
            : {
                gateway:
                  operation === 'edit'
                    ? { ...provider, baseUrl: 'https://changed.example' }
                    : {
                        ...provider,
                        models: [{ model: 'model' }, { model: 'other' }],
                      },
              },
      };
      const mutate = h.source.mutate.getMockImplementation()!;
      h.source.mutate.mockImplementationOnce((mutation) => {
        // Another writer wins after the UI check, before the transaction runs.
        // （訳）UI でのチェック後、トランザクション実行前に別の書き手が先に書き込んだ状況を再現する。
        h.writeDisk(latest);
        return mutate(mutation);
      });

      await expect(
        operation === 'edit'
          ? h.manager.updateModel(original, {
              baseUrl: original.baseUrl,
              model: original.model,
            })
          : h.manager.deleteModel('gateway/model'),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
      });
      expect(h.disk()).toEqual(latest);
      expect(h.config.getLoadedSettings()).toBe(loaded);
      expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
      expect(h.config.replaceCustomProviderSettings).not.toHaveBeenCalled();
    },
  );

  // 【補足】CRUD 操作のどれも ensureCustomProvidersAccess()（利用権限の確認）を呼ばないこと。
  // 【推測】権限確認は呼び出し側（制御レイヤー）の責務で、マネージャーは純粋な設定操作に徹する設計。
  it('leaves every CRUD operation free of access checks', async () => {
    const h = createHarness();
    const manager = h.manager;

    await manager.create(gatewayInput);
    await manager.update({ providerId: 'gateway', displayName: 'Gateway' });
    await manager.check({
      ...gatewayInput,
      baseUrl: await successfulEndpoint(),
    });
    expect(await manager.list()).toHaveLength(1);
    expect(await manager.listCached('uid')).toHaveLength(1);
    await manager.delete({ providerId: 'gateway' });

    expect(h.config.ensureCustomProvidersAccess).not.toHaveBeenCalled();
    expect(h.disk().providers).toEqual({});
  });

  // 【補足】providerId を持たない旧形式（provider + parameters 形式）の入力は、このランタイムでは扱えないとして拒否し、
  // 書き込みは一切行わない。
  it('rejects configurations without a providerId', async () => {
    const h = createHarness();
    await expect(
      h.manager.create({
        provider: 'openai',
        model: 'gpt-test',
        parameters: { api_key: 'secret' },
      }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
      message:
        'Only Custom Provider configurations are available in this runtime',
    });
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】検証エラー時、ログには不正なフィールド名（protocol）や段階（validation）を記録するが、
  // エラー内容そのものは変えず、API キーはログに出さないこと。
  it('logs the invalid field without changing the validation error', async () => {
    const h = createHarness();
    await expect(
      h.manager.check(
        { ...gatewayInput, protocol: 'invalid' },
        undefined,
        'invalid-field',
      ),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
    });
    expect(loggedEntries('warn')).toContainEqual(
      expect.objectContaining({
        request_id: 'invalid-field',
        operation: 'check',
        result: 'failed',
        stage: 'validation',
        field: 'protocol',
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      }),
    );
    expect(JSON.stringify(loggedEntries('warn'))).not.toContain(
      'private-test-credential',
    );
  });

  // 【補足】設定ファイルのパース失敗（SyntaxError）時、エラーメッセージに含まれるファイル断片
  // （秘密情報を含みうる）をログに出さず、定型文の reason だけを記録すること。
  it('reports failed settings writes without leaking parser excerpts', async () => {
    const h = createHarness();
    h.source.mutate.mockImplementationOnce(() => {
      throw new SyntaxError(
        'Unexpected token in {"private-unknown-credential"',
      );
    });

    await expect(
      h.manager.create(gatewayInput, 'bad-settings'),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed,
    });
    expect(loggedEntries('error')).toContainEqual(
      expect.objectContaining({
        request_id: 'bad-settings',
        result: 'failed',
        stage: 'parse',
        storage: 'settings.providers',
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed,
        reason: 'Failed to parse stored provider configuration',
      }),
    );
    const output = JSON.stringify(loggedEntries('error'));
    expect(output).not.toContain('private-unknown-credential');
    expect(output).not.toContain('private-test-credential');
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
  });

  // 【補足】共有のユーザー設定ソースが取得できない場合は persistFailed で、何も書き込まない。
  it('rejects writes when the shared user source is unavailable', async () => {
    const h = createHarness();
    h.state.sourceAvailable = false;
    await expect(h.manager.create(gatewayInput)).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed,
    });
    expect(h.source.mutate).not.toHaveBeenCalled();
    expect(h.disk()).toEqual({});
  });

  // 【補足】セッション側の設定が readOnly でも、マネージャーはそのポリシーに縛られず書き込めること
  // （共有ソースを直接使うため、セッションの状態に依存しない）。
  it('does not capture any session source policy', async () => {
    const h = createHarness();
    h.state.readOnly = true;
    await expect(h.manager.create(gatewayInput)).resolves.toEqual({
      providerId: 'gateway',
    });
  });

  // 【補足】書き込みはグローバル設定パス（Storage.getGlobalSettingsPath()）の共有ソースに対して 1 回だけ行い、
  // セッションのスナップショットは同一オブジェクトのまま（再読込しない）。それでも list() には反映される。
  it('writes through the shared source without capturing or refreshing a session', async () => {
    const h = createHarness();
    const snapshot = h.config.getLoadedSettings();
    await h.manager.create(gatewayInput);
    expect(h.settingsService.peekUserSettingsSource).toHaveBeenCalledWith(
      Storage.getGlobalSettingsPath(),
    );
    expect(h.source.mutate).toHaveBeenCalledOnce();
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
    expect(h.config.getLoadedSettings()).toBe(snapshot);
    expect(await h.manager.list()).toHaveLength(1);
  });

  // 【補足】外部（他プロセス）でファイルが書き換えられても、list() はキャッシュを無効化（invalidate）して
  // ディスクを読み直すので最新状態を返すこと。セッションのスナップショットは古いまま。
  it('actively reads external edits without consulting the session snapshot', async () => {
    const h = createHarness();
    expect(await h.manager.list()).toEqual([]);
    h.writeDisk({
      providers: {
        gateway: {
          baseUrl: gatewayInput.baseUrl,
          apiKey: gatewayInput.apiKey,
          model: gatewayInput.model,
        },
      },
    });
    expect(await h.manager.list()).toMatchObject([{ providerId: 'gateway' }]);
    expect(h.source.invalidate).toHaveBeenCalledTimes(2);
    expect(
      h.config.getLoadedSettings().user.settings.providers,
    ).toBeUndefined();
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
  });

  // 【補足】成功時のログに、保存完了（persisted）・変更されたフィールド名（changed_fields）・一覧件数が出ること。
  // フィールド名は出すが値（新旧の API キー）は出さない。
  it('logs storage completion, changed field names and list counts', async () => {
    const h = createHarness();
    const manager = h.manager;
    await manager.create(
      { ...gatewayInput, apiKey: 'private-old-credential' },
      'created',
    );
    await manager.update(
      { providerId: 'gateway', apiKey: 'private-new-credential' },
      'updated',
    );
    await manager.list('listed');
    await manager.delete({ providerId: 'gateway' }, 'deleted');

    expect(loggedEntries('log')).toContainEqual(
      expect.objectContaining({
        request_id: 'updated',
        result: 'success',
        persisted: true,
        changed_fields: 'apiKey',
        storage: 'settings.providers',
      }),
    );
    expect(loggedEntries('log')).toContainEqual(
      expect.objectContaining({
        request_id: 'listed',
        result: 'success',
        custom_provider_count: 1,
      }),
    );
    expect(loggedEntries('log')).toContainEqual(
      expect.objectContaining({
        request_id: 'deleted',
        result: 'success',
        persisted: true,
      }),
    );
    const output = JSON.stringify(loggedEntries('log'));
    expect(output).not.toContain('private-old-credential');
    expect(output).not.toContain('private-new-credential');
  });

  // 【補足】listCached() はキャッシュのキーとなる uid が必須で、空白だけの uid は拒否する。
  it('rejects an empty cache uid', async () => {
    const h = createHarness();
    await expect(h.manager.listCached(' ')).rejects.toThrow('requires uid');
  });

  // 【補足】list() / listCached() が秘密情報を含まない一覧を返すこと。旧形式の modelConfigs.customModels は対象外。
  // cacheOnly=true の場合は ensureCustomProvidersAccess() を永遠に解決しない Promise にしておき、
  // listCached() がそれを呼ばずに（待たずに）返せることを確認する。
  it.each([false, true])(
    'lists secret-free Custom Provider configs (cacheOnly=%s)',
    async (cacheOnly) => {
      const h = createHarness({
        providers: {
          openai: {
            baseUrl: 'https://custom.example/v1',
            apiKey: 'secret-value',
            protocol: 'openai-responses',
            model: 'custom-model',
          },
        },
        modelConfigs: {
          customModels: [
            {
              provider: 'manual',
              model: 'manual-model',
              apiKey: 'manual-secret',
            },
          ],
        },
      });
      if (cacheOnly) {
        h.config.ensureCustomProvidersAccess.mockImplementation(
          () => new Promise(() => {}),
        );
      }
      const manager = h.manager;

      const result = cacheOnly
        ? await manager.listCached('cache-user')
        : await manager.list();

      if (cacheOnly)
        expect(h.config.ensureCustomProvidersAccess).not.toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        providerId: 'openai',
        protocol: 'openai-responses',
        defaultModelId: 'custom-model',
        models: [expect.objectContaining({ id: 'custom-model' })],
      });
      expect(JSON.stringify(result)).not.toContain('secret-value');
      expect(JSON.stringify(result)).not.toContain('manual-model');
    },
  );

  // 【補足】create / update / delete の一連の流れ。update は指定したフィールドだけを変え、
  // routing などの詳細設定や無関係な設定（theme）は残る。存在しない ID の削除は notFound、
  // 既存 ID での作成は alreadyExists になる。
  it('creates, updates and deletes a Custom Provider without dropping advanced fields', async () => {
    const h = createHarness({
      theme: 'dark',
      providers: {
        gateway: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'key-1',
          model: 'model-1',
          routing: { summary: 'model-1' },
        },
      },
    });
    const manager = h.manager;

    await expect(
      manager.create({
        providerId: 'second-gateway',
        baseUrl: 'https://second.example/v1',
        apiKey: 'key-2',
        protocol: 'anthropic',
        model: 'model-2',
      }),
    ).resolves.toEqual({ providerId: 'second-gateway' });

    await manager.update({
      providerId: 'gateway',
      baseUrl: 'https://gateway.example/v2',
    });
    expect(h.disk()).toMatchObject({
      theme: 'dark',
      providers: {
        gateway: {
          baseUrl: 'https://gateway.example/v2',
          apiKey: 'key-1',
          routing: { summary: 'model-1' },
        },
      },
    });

    await manager.delete({ providerId: 'second-gateway' });
    expect(h.disk()).toEqual({
      theme: 'dark',
      providers: {
        gateway: {
          baseUrl: 'https://gateway.example/v2',
          apiKey: 'key-1',
          model: 'model-1',
          routing: { summary: 'model-1' },
        },
      },
    });
    expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
    expect(await manager.list()).toMatchObject([
      { providerId: 'gateway', baseUrl: 'https://gateway.example/v2' },
    ]);
    await expect(
      manager.delete({ providerId: 'second-gateway' }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.notFound,
    });
    await expect(
      manager.create({ ...gatewayInput, providerId: 'gateway' }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.alreadyExists,
    });
  });

  // 【補足】認証不要なローカルエンドポイント向けに apiKey: '' を扱えること:
  //   - check() では認証ヘッダー（Authorization / x-api-key）を送らない
  //   - '' は「キーなし」として保存でき、一度設定したキーを '' に戻すこともできる
  //   - ただし空白だけ（'   '）は入力ミスとして拒否する
  it('checks, creates and explicitly clears an empty Custom Provider API key', async () => {
    const h = createHarness();
    const manager = h.manager;
    const input = {
      providerId: 'local-gateway',
      baseUrl: await endpoint((req, res) => {
        expect(req.headers.authorization).toBeUndefined();
        expect(req.headers['x-api-key']).toBeUndefined();
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(completion('openai'));
      }),
      apiKey: '',
      protocol: 'openai' as const,
      model: 'local-model',
    };

    await expect(manager.check(input)).resolves.toBeUndefined();
    await expect(manager.create(input)).resolves.toEqual({
      providerId: 'local-gateway',
    });
    expect(h.disk().providers?.['local-gateway']).toMatchObject({
      apiKey: '',
    });

    await manager.update({
      providerId: 'local-gateway',
      apiKey: 'temporary-key',
    });
    await manager.update({ providerId: 'local-gateway', apiKey: '' });
    expect(h.disk().providers?.['local-gateway']).toMatchObject({
      apiKey: '',
    });

    await expect(
      manager.check({ ...input, apiKey: '   ' }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      message: 'apiKey must be a non-empty string',
    });
  });

  // 【補足】モデル能力（ツール対応・画像入力・思考設定など）が作成・更新時にそのまま保存されること。
  it('persists model capabilities when creating and updating a Custom Provider', async () => {
    const h = createHarness();
    const manager = h.manager;
    const capabilities = {
      tools: true,
      vision: true,
      cacheControl: true,
      thinking: {
        modes: ['enabled', 'adaptive'],
        preferredMode: 'adaptive',
        requiresBudgetForEnabled: false,
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
        requiredBetasForEffort: ['effort-beta'],
      },
    };

    await manager.create({
      providerId: 'gateway',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'secret',
      protocol: 'anthropic',
      model: 'model-1',
      models: [{ model: 'model-1', capabilities }],
    });
    expect(h.disk().providers?.['gateway']).toMatchObject({
      models: [{ model: 'model-1', capabilities }],
    });

    const disabled = {
      vision: false,
      thinking: {
        modes: [],
        supportsEffort: false,
        supportedEffortLevels: [],
      },
    };
    await manager.update({
      providerId: 'gateway',
      models: [{ model: 'model-1', capabilities: disabled }],
    });
    expect(h.disk().providers?.['gateway']).toMatchObject({
      models: [{ model: 'model-1', capabilities: disabled }],
    });
  });

  // 【補足】不正な能力値（vision: 'yes'）は入口で検証して invalid にし、field で位置を示す。書き込みはしない。
  it('rejects invalid Custom Provider model capabilities at the control boundary', async () => {
    const h = createHarness();
    await expect(
      h.manager.create({
        providerId: 'gateway',
        baseUrl: 'https://gateway.example/v1',
        apiKey: 'secret',
        models: [{ model: 'model-1', capabilities: { vision: 'yes' } }],
      }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
      field: 'models[0].capabilities.vision',
    });
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】check() は実際に HTTP で疎通確認するが、設定は保存しない。成功ログに stage: 'upstream_check' が出る。
  it('checks Custom Provider candidates over HTTP without persisting them', async () => {
    const h = createHarness();
    await h.manager.check(
      {
        providerId: 'gateway',
        baseUrl: await successfulEndpoint(),
        apiKey: 'secret',
        protocol: 'openai',
        model: 'z-ai/glm-5.3-flash',
      },
      undefined,
      'custom-network-check',
    );

    expect(h.source.mutate).not.toHaveBeenCalled();
    expect(loggedEntries('log')).toContainEqual(
      expect.objectContaining({
        request_id: 'custom-network-check',
        operation: 'check',
        stage: 'upstream_check',
        result: 'success',
      }),
    );
  });

  // 【補足】4 つのプロトコルそれぞれについて、check() の実通信を検証するパラメーター化テスト。
  // path は送信先のエンドポイント、authHeader は API キーを載せるヘッダー名
  // （OpenAI 系は Authorization: Bearer、Anthropic の api-key 方式は x-api-key、Gemini は x-goog-api-key）。
  // '$protocol' は各パラメーターオブジェクトの protocol プロパティがテスト名に埋め込まれる記法。
  describe.each([
    {
      protocol: 'openai',
      path: '/v1/chat/completions',
      authType: 'bearer',
      authHeader: 'authorization',
    },
    {
      protocol: 'openai-responses',
      path: '/v1/responses',
      authType: 'bearer',
      authHeader: 'authorization',
    },
    {
      protocol: 'anthropic',
      path: '/v1/messages',
      authType: 'api-key',
      authHeader: 'x-api-key',
    },
    {
      protocol: 'gemini',
      path: '/v1/models/vendor%2Fmodel:streamGenerateContent?alt=sse',
      authType: 'google-api-key',
      authHeader: 'x-goog-api-key',
    },
  ] as const)(
    '$protocol real check',
    ({ protocol, path, authType, authHeader }) => {
      // 【補足】check() の送信内容を検証する:
      //   - POST で正しいパスへ、正しい認証ヘッダーで送る
      //   - 候補設定の既定モデル（vendor/model）を使い、ツール定義は送らない
      //   - 保存済みの maxTokens 設定（9000）やモデルの maxOutputTokens（4096）ではなく、固定の 16 トークン上限で送る
      //   - プロンプトは 'Reply with OK.'（プロトコルごとのメッセージ形式で）
      //   - 設定ソースの読み書きもレジストリ登録もしない（純粋なチェック）
      it('sends the candidate default model, authentication and output limit through the real protocol', async () => {
        const h = createHarness({
          model: {
            preferences: { 'gateway/vendor/model': { maxTokens: 9000 } },
          },
        });
        const before = h.disk();
        const requests: Array<{
          method?: string;
          url?: string;
          headers: Record<string, unknown>;
          body: Record<string, unknown>;
        }> = [];
        const baseUrl = await endpoint(async (req, res) => {
          let raw = '';
          for await (const chunk of req) raw += chunk;
          requests.push({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: JSON.parse(raw),
          });
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(completion(protocol));
        });
        await h.manager.check({
          ...gatewayInput,
          protocol,
          baseUrl,
          authType,
          model: 'vendor/model',
          models: [
            { model: 'other-model' },
            { model: 'vendor/model', maxOutputTokens: 4096 },
          ],
        });
        expect(requests).toHaveLength(1);
        const request = requests[0];
        expect(request.method).toBe('POST');
        expect(request.url).toBe(path);
        expect(request.headers[authHeader]).toBe(
          authHeader === 'authorization'
            ? `Bearer ${gatewayInput.apiKey}`
            : gatewayInput.apiKey,
        );
        expect(request.body).not.toHaveProperty('tools');
        if (protocol === 'gemini') {
          expect(request.body).toMatchObject({
            contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
            generationConfig: { maxOutputTokens: 16 },
          });
        } else {
          expect(request.body).toMatchObject({
            model: 'vendor/model',
            stream: true,
          });
          expect(
            request.body[
              protocol === 'openai-responses'
                ? 'max_output_tokens'
                : 'max_tokens'
            ],
          ).toBe(16);
          if (protocol === 'openai-responses') {
            expect(request.body['input']).toEqual([
              { type: 'message', role: 'user', content: 'Reply with OK.' },
            ]);
          } else {
            expect(request.body['messages']).toEqual([
              {
                role: 'user',
                content:
                  protocol === 'anthropic'
                    ? [{ type: 'text', text: 'Reply with OK.' }]
                    : 'Reply with OK.',
              },
            ]);
          }
        }
        expect(h.disk()).toEqual(before);
        expect(h.source.read).not.toHaveBeenCalled();
        expect(h.source.mutate).not.toHaveBeenCalled();
        expect(h.registry.getPublicModels()).toEqual([]);
      });

      // 【補足】create / update は通信を伴わない静的な保存操作であること（接続先が 401 を返す状態でも保存でき、リクエスト数は 0）。
      it('keeps create and update static even when the endpoint would reject inference', async () => {
        let requests = 0;
        const baseUrl = await endpoint((_req, res) => {
          requests++;
          res.writeHead(401).end();
        });
        const h = createHarness();
        await h.manager.create({ ...gatewayInput, protocol, baseUrl });
        await h.manager.update({
          providerId: 'gateway',
          apiKey: 'updated-key',
          model: 'updated-model',
        });
        expect(h.disk().providers?.['gateway']).toMatchObject({
          apiKey: 'updated-key',
          model: 'updated-model',
        });
        expect(requests).toBe(0);
      });

      // 【補足】認証失敗（401）はエラーとして返し、status と code を保持する。
      // 環境変数から展開された実際の API キーが上流のエラーメッセージに含まれていても、
      // エラーオブジェクト（inspect で深く展開しても）やログからは伏せ字化（redact）されていること。
      it('rejects authentication failures and redacts resolved credentials', async () => {
        vi.stubEnv('CUSTOM_CHECK_API_KEY', 'resolved-private-credential');
        const h = createHarness();
        const baseUrl = await endpoint((_req, res) => {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'invalid_api_key',
                message: 'Rejected resolved-private-credential',
              },
            }),
          );
        });
        const error = await h.manager
          .check({
            ...gatewayInput,
            protocol,
            baseUrl,
            apiKey: '${CUSTOM_CHECK_API_KEY}',
          })
          .catch((failure: unknown) => failure);
        expect(error).toMatchObject({ status: 401, code: 'invalid_api_key' });
        expect(inspect(error, { depth: 10 })).not.toContain(
          'resolved-private-credential',
        );
        expect(JSON.stringify(loggedEntries('warn'))).not.toContain(
          'resolved-private-credential',
        );
        expect(h.source.mutate).not.toHaveBeenCalled();
      });

      // 【補足】通信中に AbortController で中断すると、指定した中断理由（reason）そのもので reject され、
      // サーバー側でも接続が閉じられる（res の 'close' イベント）こと。接続が残り続けるリークを防ぐ確認。
      // received / disconnected は「サーバーがリクエストを受けた」「接続が閉じた」を待つための Promise。
      it('cancels an in-flight request and closes its connection', async () => {
        let started!: () => void;
        const received = new Promise<void>((resolve) => {
          started = resolve;
        });
        let closed!: () => void;
        const disconnected = new Promise<void>((resolve) => {
          closed = resolve;
        });
        const baseUrl = await endpoint((_req, res) => {
          res.on('close', closed);
          started();
        });
        const h = createHarness();
        const controller = new AbortController();
        const pending = h.manager.check(
          { ...gatewayInput, protocol, baseUrl },
          controller.signal,
        );
        const reason = new DOMException('Cancelled', 'AbortError');
        const settled = pending.catch((error: unknown) => error);
        await received;
        controller.abort(reason);
        expect(await settled).toBe(reason);
        await disconnected;
        expect(h.source.mutate).not.toHaveBeenCalled();
      });

      // 【補足】HTTP 200 でも中身が JSON でない壊れたストリームは、プロトコルエラー（kind: 'protocol'）として失敗させる。
      // 「つながった」だけで成功扱いにしないための確認。
      it('rejects malformed HTTP 200 streams instead of treating connectivity as success', async () => {
        const baseUrl = await endpoint((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end('data: not-json\n\n');
        });
        const h = createHarness();
        await expect(
          h.manager.check({ ...gatewayInput, protocol, baseUrl }),
        ).rejects.toMatchObject({ kind: 'protocol' });
        expect(h.source.mutate).not.toHaveBeenCalled();
      });

      // 【補足】'OK' のテキストは届いたが終了イベント（finish_reason / response.completed / message_stop 等）が無いまま
      // 切れたストリームは失敗扱いにすること。
      it('rejects a stream that emits text but ends before completion', async () => {
        const partial: Record<CustomModelProviderProtocol, unknown[]> = {
          openai: [
            {
              id: 'reply',
              choices: [
                { index: 0, delta: { content: 'OK' }, finish_reason: null },
              ],
            },
          ],
          'openai-responses': [
            { type: 'response.created', response: { id: 'reply' } },
            {
              type: 'response.output_text.delta',
              output_index: 0,
              delta: 'OK',
            },
          ],
          anthropic: [
            {
              type: 'message_start',
              message: { id: 'reply', role: 'assistant', content: [] },
            },
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'OK' },
            },
          ],
          gemini: [
            {
              candidates: [
                { content: { role: 'model', parts: [{ text: 'OK' }] } },
              ],
            },
          ],
        };
        const baseUrl = await endpoint((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(
            partial[protocol]
              .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
              .join(''),
          );
        });
        await expect(
          createHarness().manager.check({ ...gatewayInput, protocol, baseUrl }),
        ).rejects.toThrow('Model stream ended before completion');
      });
    },
  );

  // 【補足】入力が不正な場合や、呼び出し前に既に中断済みの AbortSignal を渡した場合は、HTTP を送る前に失敗すること。
  it('rejects invalid candidates and pre-cancelled checks before sending HTTP', async () => {
    let requests = 0;
    const baseUrl = await endpoint((_req, res) => {
      requests++;
      res.end();
    });
    const h = createHarness();
    await expect(
      h.manager.check({ ...gatewayInput, baseUrl, protocol: 'invalid' }),
    ).rejects.toMatchObject({
      code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.invalid,
    });
    const controller = new AbortController();
    const reason = new DOMException('Cancelled', 'AbortError');
    controller.abort(reason);
    await expect(
      h.manager.check({ ...gatewayInput, baseUrl }, controller.signal),
    ).rejects.toBe(reason);
    expect(requests).toBe(0);
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】サーバーが応答しないまま止まった場合、30 秒でタイムアウト（TimeoutError）すること。
  // vi.useFakeTimers で setTimeout / clearTimeout だけを偽物にし、advanceTimersByTimeAsync で 30 秒を即座に進める
  // （実際に 30 秒待たずに済む）。ネットワーク I/O は本物のまま。
  it('times out a stalled real HTTP check after 30 seconds', async () => {
    let started!: () => void;
    const received = new Promise<void>((resolve) => {
      started = resolve;
    });
    const baseUrl = await endpoint((_req, _res) => {
      started();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = createHarness();
    const pending = h.manager.check({ ...gatewayInput, baseUrl });
    const settled = pending.catch((error: unknown) => error);
    await received;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled).toMatchObject({
      name: 'TimeoutError',
      message: 'Custom Provider check timed out',
    });
    expect(h.source.mutate).not.toHaveBeenCalled();
  });
});
