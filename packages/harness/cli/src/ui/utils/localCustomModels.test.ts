/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: localCustomModels.ts の単体テスト。/model 画面からユーザー独自のプロバイダー
// （Custom Provider / BYOK）を追加・編集・削除する処理について、主に次の点を検証する。
// - 保存の前に「操作してよいか（アクセス権、読み取り専用、信頼されたフォルダか）」を確認すること。
// - 中断（AbortSignal）や接続確認の失敗時に、設定ファイルへ一切書き込まないこと。
// - 保存は成功したが実行中のセッションへの反映に失敗した場合を、applied: false として区別して報告すること。
// - ユーザー設定以外（プロジェクト・ローカル・コマンドライン指定）由来のプロバイダーは削除させないこと。
// Config 全体は重いので、必要なメソッドだけを持つ偽オブジェクトを createHarness() で作る。
// 実際に動かした場合の確認は localCustomModels.runtime.test.ts にある。
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CustomProviderManager,
  CUSTOM_MODEL_PROVIDER_CONFIG_ERROR,
  runLogger,
  type Config,
} from '@qwen-code/core';
import { CustomProviderRegistry } from '../../../../core/src/provider/custom/registry.js';
import {
  resolveEnvVarsInObject,
  type LoadedSettings,
  type SettingsService,
} from '@qwen-code/resource';
import {
  createLocalProviderFromTui,
  deleteLocalProviderFromTui,
  getLocalModelEdit,
  getLocalProviderDeletionBlock,
  refreshLocalProvidersFromTui,
  updateLocalModelFromTui,
} from './localCustomModels.js';

// 【補足】プロバイダー ID → 設定内容 の対応表と、providers を持ちうる設定全体の型（テスト用の緩い型）。
type ProviderMap = Record<string, Record<string, unknown>>;
type SettingsRoot = Record<string, unknown> & { providers?: ProviderMap };
// 【補足】テストで使う OpenAI 互換プロバイダー設定。プロバイダー ID "gateway" と組み合わせると、
// モデルのキーは "gateway/vendor/model" になる。
const provider = {
  baseUrl: 'https://gateway.example/v1',
  apiKey: '',
  model: 'vendor/model',
};
const input = { providerId: 'gateway', ...provider };

// 【補足】テスト用の環境一式を作るヘルパー。
// - disk: ユーザー設定ファイルの代わりの変数。source.mutate で変更関数が true を返したときだけ書き換わる。
// - overrides: プロジェクト・ローカル・コマンドライン指定（flag）の各階層に置くプロバイダー設定。
// - state: 読み取り専用か、フォルダーが信頼済みか、カスタムプロバイダーの利用モード（local / sdk / disabled）。
// - snapshot(): 現在の disk と overrides から LoadedSettings 相当を作る。merged.providers は
//   「ユーザー < プロジェクト < ローカル < flag」の順に上書きする。getter（get readOnly() など）にして
//   state の変更が後から反映されるようにしている。
// - manager: 本物の CustomProviderManager（設定の作成・更新・削除を行う）。
// - registry: 表示用のプロバイダー一覧。config.reloadModelConfigFromDisk() で設定を再読み込みすると更新される。
// 戻り値の asConfig は、偽の config を Config 型として関数に渡すためのキャスト。
function createHarness(initial: SettingsRoot = {}) {
  let disk = structuredClone(initial);
  const overrides = {
    project: {} as ProviderMap,
    local: {} as ProviderMap,
    flag: {} as ProviderMap,
  };
  const state = {
    readOnly: false,
    trusted: true,
    accessMode: 'local' as 'local' | 'sdk' | 'disabled',
  };
  const snapshot = () => {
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
      get isTrusted() {
        return state.trusted;
      },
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
    peekUserSettingsSource: () => source,
  } as unknown as SettingsService;
  const manager = new CustomProviderManager(settingsService);
  // CRUD tests isolate the upstream; cancellation tests below restore the real check.
  // 作成・取得・更新・削除のテストは上流を分離し、後続のキャンセルのテストでは実際のチェックに戻す。
  vi.spyOn(manager, 'check').mockResolvedValue(undefined);
  const registry = new CustomProviderRegistry();
  registry.replace(loaded.merged.providers);
  const config = {
    getCustomProviderManager: () => manager,
    getLoadedSettings: () => loaded,
    getCustomProviderAccessMode: () => state.accessMode,
    ensureCustomProvidersAccess: vi.fn(async () => true),
    getCustomProviderRegistry: () => registry,
    getModelProviderManager: () => ({
      getModel: vi.fn(async (key: string) => registry.getModelDescriptor(key)),
    }),
    reloadModelConfigFromDisk: vi.fn(async () => {
      loaded = snapshot();
      await config.replaceCustomProviderSettings(loaded.merged.providers);
    }),
    getCustomProvidersState: () => ({ status: 'active' }),
    replaceCustomProviderSettings: vi.fn(async (providers: unknown) => {
      registry.replace(providers);
      return { status: 'active' };
    }),
  };
  return {
    config,
    asConfig: config as unknown as Config,
    manager,
    registry,
    source,
    state,
    overrides,
    disk: () => disk,
    writeDisk: (next: SettingsRoot) => {
      disk = structuredClone(next);
    },
  };
}

// 【補足】各テストの前にログ出力を黙らせ、後でスパイと環境変数を元に戻す。
describe('localCustomModels', () => {
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(runLogger, level).mockImplementation(() => {});
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】追加の基本動作。保存は manager.create に任せ（自前で書かない）、保存後に設定を 1 回再読み込みして
  // 一覧に新しいモデルが現れること、無関係な設定（theme）を壊さないことを確認する。
  it('borrows CRUD and applies the merged session settings after persistence', async () => {
    const h = createHarness({ theme: 'keep' });
    const create = vi.spyOn(h.manager, 'create');
    await expect(
      createLocalProviderFromTui(h.asConfig, input),
    ).resolves.toEqual({
      modelKey: 'gateway/vendor/model',
      applied: true,
    });
    expect(create).toHaveBeenCalledWith(input);
    expect(h.config.reloadModelConfigFromDisk).toHaveBeenCalledOnce();
    expect(h.registry.getPublicModels()).toMatchObject([
      { key: 'gateway/vendor/model' },
    ]);
    expect(h.disk()['theme']).toBe('keep');
  });

  // 【補足】保存前の接続確認（check）の通信中に中断した場合のテスト。3 種のプロトコルそれぞれで、
  // 本物の check を使い、127.0.0.1 の空きポート（listen(0)）で応答を返さない HTTP サーバーを立てて確認する。
  // 手順: 1) 追加処理を開始する。2) サーバーがリクエストを受け取るまで待つ。3) controller.abort() で中断する。
  // 期待: 処理が AbortError で失敗し、実際の HTTP 接続も閉じられ（requestClosed）、onPersist も設定の書き込みも
  // 再読み込みも行われない。
  // `let received!: () => void` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  // finally でサーバーを確実に閉じ、他のテストにポートや接続が残らないようにする。
  it.each(['openai', 'openai-responses', 'anthropic'] as const)(
    'aborts the actual %s check request without writing settings',
    async (protocol) => {
      const h = createHarness({ theme: 'keep' });
      vi.mocked(h.manager.check).mockRestore();
      const controller = new AbortController();
      const onPersist = vi.fn();
      let received!: () => void;
      let closed!: () => void;
      const requestReceived = new Promise<void>((resolve) => {
        received = resolve;
      });
      const requestClosed = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const server = createServer((req, res) => {
        req.resume();
        res.on('close', closed);
        req.on('end', received);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      try {
        const port = (server.address() as { port: number }).port;
        const result = createLocalProviderFromTui(
          h.asConfig,
          {
            ...input,
            protocol,
            apiKey: 'test-key',
            baseUrl: `http://127.0.0.1:${port}/v1`,
          },
          { signal: controller.signal, onPersist },
        );
        const caught = result.catch((error: unknown) => error);
        await requestReceived;
        controller.abort();
        expect(await caught).toMatchObject({ name: 'AbortError' });
        await requestClosed;
        expect(onPersist).not.toHaveBeenCalled();
        expect(h.source.mutate).not.toHaveBeenCalled();
        expect(h.disk()).toEqual({ theme: 'keep' });
        expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
      } finally {
        controller.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  // 【補足】アクセス権の確認中に中断された場合は、接続確認にも進まず、何も書き込まない。
  it('does not check or persist when cancelled during access validation', async () => {
    const h = createHarness();
    const controller = new AbortController();
    h.config.ensureCustomProvidersAccess.mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(
      createLocalProviderFromTui(h.asConfig, input, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.manager.check).not.toHaveBeenCalled();
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】接続確認の後、既存モデルの重複チェック中に中断された場合も、保存には進まない。
  it('does not persist when cancelled after check during model lookup', async () => {
    const h = createHarness();
    const controller = new AbortController();
    const onPersist = vi.fn();
    h.config.getModelProviderManager = () => ({
      getModel: vi.fn(async () => {
        controller.abort();
        return undefined;
      }),
    });
    await expect(
      createLocalProviderFromTui(h.asConfig, input, {
        signal: controller.signal,
        onPersist,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.manager.check).toHaveBeenCalledWith(input, controller.signal);
    expect(onPersist).not.toHaveBeenCalled();
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】onPersist（「これから保存する」という通知。UI 側で中断ボタンを無効化するなどに使う【推測】）は、
  // 接続確認の後、かつ実際の書き込みの前に 1 回だけ呼ばれることを、コールバックの中で検証する。
  it('marks persistence only after check and before writing', async () => {
    const h = createHarness();
    const onPersist = vi.fn(() => {
      expect(h.manager.check).toHaveBeenCalledOnce();
      expect(h.source.mutate).not.toHaveBeenCalled();
    });
    await createLocalProviderFromTui(h.asConfig, input, { onPersist });
    expect(onPersist).toHaveBeenCalledOnce();
    expect(h.disk().providers?.['gateway']).toBeDefined();
  });

  // 【補足】接続確認が失敗したら、そのエラーをそのまま返し、保存しない。
  it('does not persist a failed check', async () => {
    const h = createHarness();
    const failure = new Error('upstream rejected');
    vi.mocked(h.manager.check).mockRejectedValueOnce(failure);
    const onPersist = vi.fn();
    await expect(
      createLocalProviderFromTui(h.asConfig, input, { onPersist }),
    ).rejects.toBe(failure);
    expect(onPersist).not.toHaveBeenCalled();
    expect(h.source.mutate).not.toHaveBeenCalled();
  });

  // 【補足】再読み込みでは、ユーザー設定とプロジェクト設定の両方のプロバイダーが一覧に反映される。
  it('refreshes from user and project settings', async () => {
    const h = createHarness({ providers: { gateway: provider } });
    h.overrides.project['project'] = { ...provider, model: 'project-model' };
    await refreshLocalProvidersFromTui(h.asConfig);
    expect(h.registry.getPublicModels().map((model) => model.key)).toEqual([
      'gateway/vendor/model',
      'project/project-model',
    ]);
  });

  // 【補足】設定ファイルには保存され表示用の一覧にも出ているが、推論で使う ModelProviderManager からは
  // まだ取得できない場合、applied: false を返す（「保存はしたが、まだ使えない」ことを正しく伝えるため）。
  it('does not report applied when only the display registry contains the saved model', async () => {
    const h = createHarness();
    h.config.getModelProviderManager = () => ({
      getModel: vi.fn(async () => undefined),
    });
    await expect(
      createLocalProviderFromTui(h.asConfig, input),
    ).resolves.toEqual({
      modelKey: 'gateway/vendor/model',
      applied: false,
    });
    expect(h.disk().providers?.['gateway']).toBeDefined();
  });

  // 【補足】画面を開いた後に別の処理が設定ファイルを書き換えていても（writeDisk）、追加時にはその最新の内容に
  // 自分の変更だけを足し、他の設定やプロバイダーを消さないことを確認する。
  it('keeps concurrent unrelated configurations when creating', async () => {
    const h = createHarness({ custom: 'keep' });
    h.writeDisk({ custom: 'keep', providers: { other: provider } });
    await createLocalProviderFromTui(h.asConfig, input);
    expect(h.disk()).toMatchObject({
      custom: 'keep',
      providers: { other: provider },
    });
    expect(
      h.registry
        .getPublicModels()
        .map((model) => model.key)
        .sort(),
    ).toEqual(['gateway/vendor/model', 'other/vendor/model']);
  });

  // 【補足】保存後のセッションへの反映（replaceCustomProviderSettings）が失敗しても、設定ファイルへの保存は残り、
  // 結果は例外ではなく applied: false で報告されることを、追加と更新の両方で確認する。
  it.each(['create', 'update'] as const)(
    'reports durable %s separately from a failed refresh',
    async (operation) => {
      const h = createHarness(
        operation === 'update' ? { providers: { gateway: provider } } : {},
      );
      h.config.replaceCustomProviderSettings.mockRejectedValueOnce(
        new Error('runtime unavailable'),
      );
      const result =
        operation === 'create'
          ? await createLocalProviderFromTui(h.asConfig, input)
          : await updateLocalModelFromTui(
              h.asConfig,
              getLocalModelEdit(h.asConfig, 'gateway/vendor/model')!,
              {
                baseUrl: 'https://updated.example',
                model: { model: 'vendor/model' },
              },
            );
      expect(result).toEqual({
        modelKey: 'gateway/vendor/model',
        applied: false,
      });
      expect(h.disk().providers?.['gateway']).toBeDefined();
    },
  );

  // 【補足】保存してはいけない 4 つの状況。利用モードが sdk（SDK 経由の利用）か disabled、アクセス確認が拒否、
  // ユーザー設定が読み取り専用。読み取り専用は persistFailed、それ以外は accessDenied のエラーになり、書き込みは行われない。
  it.each(['sdk', 'disabled', 'access-denied', 'readonly'] as const)(
    'rejects creation before writing (%s)',
    async (scenario) => {
      const h = createHarness();
      if (scenario === 'sdk' || scenario === 'disabled')
        h.state.accessMode = scenario;
      if (scenario === 'access-denied')
        h.config.ensureCustomProvidersAccess.mockResolvedValueOnce(false);
      if (scenario === 'readonly') h.state.readOnly = true;
      await expect(
        createLocalProviderFromTui(h.asConfig, input),
      ).rejects.toMatchObject({
        code:
          scenario === 'readonly'
            ? CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed
            : CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
      });
      expect(h.source.mutate).not.toHaveBeenCalled();
    },
  );

  // 【補足】削除の可否の判定表。削除できるのは「ユーザー設定にだけあり、モデルが 1 つだけのプロバイダー」のみ。
  // - project / local / flag: 他の階層にも同じ ID がある（ユーザー設定を消しても別の設定が残る）→ 'source' で拒否。
  // - shared: 1 つのプロバイダーに複数モデルがある（他のモデルまで消えてしまう）→ 'shared' で拒否。
  // - readonly: 読み取り専用 → 拒否。
  // - changed: 判定時は削除可能だったが、その後プロジェクト設定に同じ ID が現れた → 削除実行時に改めて拒否する。
  // 拒否された場合は設定ファイルが元のままであることも確認する。
  it.each([
    'user',
    'project',
    'local',
    'flag',
    'shared',
    'readonly',
    'changed',
  ] as const)(
    'deletes only a user-owned single-model provider (%s)',
    async (scope) => {
      const own = {
        ...provider,
        ...(scope === 'shared'
          ? { models: [{ model: 'vendor/model' }, { model: 'other' }] }
          : {}),
      };
      const initial = { theme: 'keep', providers: { gateway: own } };
      const h = createHarness(initial);
      if (scope === 'project' || scope === 'local' || scope === 'flag')
        h.overrides[scope]['gateway'] = own;
      if (scope === 'readonly') h.state.readOnly = true;
      if (scope === 'changed') {
        expect(
          getLocalProviderDeletionBlock(h.asConfig, 'gateway/vendor/model'),
        ).toBeUndefined();
        h.overrides.project['gateway'] = own;
      }
      if (scope === 'user') {
        await deleteLocalProviderFromTui(h.asConfig, 'gateway/vendor/model');
        expect(h.disk()).toEqual({ theme: 'keep', providers: {} });
      } else {
        expect(
          getLocalProviderDeletionBlock(h.asConfig, 'gateway/vendor/model'),
        ).toBe(scope === 'shared' ? 'shared' : 'source');
        await expect(
          deleteLocalProviderFromTui(h.asConfig, 'gateway/vendor/model'),
        ).rejects.toMatchObject({
          code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
        });
        expect(h.disk()).toEqual(initial);
      }
    },
  );

  // 【補足】信頼されていないフォルダーのプロジェクト設定は読み込まれない（無効）ので、そこに同じ ID があっても
  // ユーザー設定のプロバイダーの削除を妨げない。
  it('does not block user edits because of an untrusted project override', async () => {
    const h = createHarness({ providers: { gateway: provider } });
    h.state.trusted = false;
    h.overrides.project['gateway'] = provider;
    expect(
      getLocalProviderDeletionBlock(h.asConfig, 'gateway/vendor/model'),
    ).toBeUndefined();
    await deleteLocalProviderFromTui(h.asConfig, 'gateway/vendor/model');
    expect(h.disk().providers).toEqual({});
  });

  // 【補足】表示用の一覧（registry）が空でも、ユーザー設定から直接編集用の情報を取得できる。
  it('allows editing an owned provider without a legacy registry snapshot', () => {
    const h = createHarness({ providers: { gateway: provider } });
    h.registry.clear();
    expect(
      getLocalProviderDeletionBlock(h.asConfig, 'gateway/vendor/model'),
    ).toBeUndefined();
    expect(getLocalModelEdit(h.asConfig, 'gateway/vendor/model')).toMatchObject(
      {
        providerId: 'gateway',
        modelKey: 'gateway/vendor/model',
      },
    );
  });

  // 【補足】競合の検出のテスト。書き込みの直前（mutate の中）に別の処理が設定を変えた状況を再現する。
  // 編集対象の内容が変わっていた（edit）、モデルが増えていた（delete-shared）、プロバイダー自体が消えていた
  // （delete-removed）のいずれでも、manager 側の書き込み時チェックで accessDenied になり、最新の内容を上書きしない。
  // getMockImplementation() で元の mutate 実装を取り出し、1 回目だけ「先に最新内容を書いてから元の処理を呼ぶ」実装に差し替えている。
  it.each(['edit', 'delete-shared', 'delete-removed'] as const)(
    'delegates transaction-time conflict checks (%s)',
    async (operation) => {
      const h = createHarness({ providers: { gateway: provider } });
      const original = getLocalModelEdit(h.asConfig, 'gateway/vendor/model')!;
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
                        models: [{ model: 'vendor/model' }, { model: 'other' }],
                      },
              },
      };
      const mutate = h.source.mutate.getMockImplementation()!;
      h.source.mutate.mockImplementationOnce((mutation) => {
        h.writeDisk(latest);
        return mutate(mutation);
      });
      await expect(
        operation === 'edit'
          ? updateLocalModelFromTui(h.asConfig, original, {
              baseUrl: original.baseUrl,
              model: original.model,
            })
          : deleteLocalProviderFromTui(h.asConfig, 'gateway/vendor/model'),
      ).rejects.toMatchObject({
        code: CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.accessDenied,
      });
      expect(h.disk()).toEqual(latest);
      expect(h.config.reloadModelConfigFromDisk).not.toHaveBeenCalled();
    },
  );

  // 【補足】更新は manager.updateModel に任せ、その後セッションを再読み込みする。
  // API キーが環境変数参照（${LOCAL_EDIT_KEY}）で書かれている場合、編集用の情報には展開後の秘密の値を含めず、
  // 保存後も設定ファイルには参照の文字列のまま残る（秘密情報を設定ファイルに書き出さない）ことを確認する。
  it('updates through the manager and then refreshes the session', async () => {
    vi.stubEnv('LOCAL_EDIT_KEY', 'resolved-secret');
    const h = createHarness({
      providers: { gateway: { ...provider, apiKey: '${LOCAL_EDIT_KEY}' } },
    });
    const original = getLocalModelEdit(h.asConfig, 'gateway/vendor/model')!;
    expect(JSON.stringify(original)).not.toContain('resolved-secret');
    const update = vi.spyOn(h.manager, 'updateModel');
    const patch = {
      baseUrl: original.baseUrl,
      model: { ...original.model, contextWindow: 256000 },
    };
    await expect(
      updateLocalModelFromTui(h.asConfig, original, patch),
    ).resolves.toEqual({ modelKey: original.modelKey, applied: true });
    expect(update).toHaveBeenCalledWith(original, patch);
    expect(h.disk().providers?.['gateway']?.['apiKey']).toBe(
      '${LOCAL_EDIT_KEY}',
    );
    expect(h.registry.getPublicModels()[0]?.contextWindow).toBe(256000);
  });
});
