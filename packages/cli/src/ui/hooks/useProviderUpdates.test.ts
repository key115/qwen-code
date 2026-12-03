/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  AuthType,
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
  CODING_PLAN_GLOBAL_BASE_URL,
  codingPlanProvider,
  TOKEN_PLAN_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
  TOKEN_PLAN_GLOBAL_BASE_URL,
  tokenPlanProvider,
  buildProviderTemplate,
  computeModelListVersion,
  PROVIDER_METADATA_NS,
  discoverProviderModels,
} from '@qwen-code/qwen-code-core';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '../../config/settings.js';
import { setNestedPropertySafe } from '../../config/settingsUtils.js';
import { useProviderUpdates } from './useProviderUpdates.js';

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  discoverProviderModels: vi.fn(),
}));

vi.mock('../../config/settingsUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settingsUtils.js')>();
  return {
    ...actual,
    backupSettingsFile: vi.fn(),
    restoreSettingsFromBackup: vi.fn(),
    cleanupSettingsBackup: vi.fn(),
  };
});

const chinaTemplate = buildProviderTemplate(
  codingPlanProvider,
  CODING_PLAN_CHINA_BASE_URL,
);
const chinaVersion = computeModelListVersion(chinaTemplate);

const tokenTemplate = buildProviderTemplate(
  tokenPlanProvider,
  TOKEN_PLAN_BASE_URL,
);
const tokenVersion = computeModelListVersion(tokenTemplate);

const METADATA_KEY = 'coding-plan';
const TOKEN_METADATA_KEY = 'token-plan';

// 【補足】このファイルの役割: useProviderUpdates フック（組み込みプロバイダー Coding Plan / Token Plan の
// モデル一覧テンプレートが更新されたことを検出し、「更新 / 後で / スキップ」を尋ねて settings を書き換えるフック）
// の単体テスト。本体は ./useProviderUpdates.ts、呼び出し元は packages/cli/src/ui/AppContainer.tsx。
// 【補足】判定の仕組み（テストを読む前提知識）:
//   - settings の providerMetadata.<key>（key は 'coding-plan' / 'token-plan'）に、インストール時の
//     モデル一覧バージョン（version、テンプレートから計算したハッシュ）などを保存している。
//   - 起動時に「現在の CLI 同梱テンプレートのバージョン」と保存済み version を比べ、違えば更新を提示する。
//   - 「スキップ」は ignoredVersion、「後で」は postponedVersion + postponedAt（24 時間のクールダウン）を保存する。
//   - モデル探索（discoverProviderModels、/models API）が使える場合は、保存済み API キーで実際に
//     提供されているモデルだけに更新内容を絞り込む（後半の 'model discovery' 以下）。
// 【補足】テストの共通パターン:
//   1. mockSettings.merged に modelProviders（インストール済みモデル）と providerMetadata を仕込む。
//   2. renderHook でフックを動かし、waitFor で providerUpdateRequest（確認ダイアログの要求）が出るのを待つ。
//   3. onConfirm('update' | 'later' | 'skip') を呼び、setValue / setValues に何が書かれたかを検証する。
describe('useProviderUpdates', () => {
  let userSettingsFile:
    | {
        settings: Record<string, unknown>;
        originalSettings: Record<string, unknown>;
        path: string;
      }
    | undefined;
  const mockSettings = {
    merged: {
      modelProviders: {} as Record<string, unknown>,
      [PROVIDER_METADATA_NS]: {} as Record<string, unknown>,
    } as Record<string, unknown>,
    setValue: vi.fn(),
    setValues: vi.fn(),
    forScope: vi.fn((scope: SettingScope) =>
      scope === SettingScope.User
        ? mockSettings.user
        : scope === SettingScope.Workspace
          ? mockSettings.workspace
          : scope === SettingScope.System
            ? mockSettings.system
            : mockSettings.systemDefaults,
    ),
    recomputeMerged: vi.fn(),
    isTrusted: true,
    workspace: {
      settings: {},
      originalSettings: {},
      path: '/tmp/workspace-settings.json',
    },
    system: {
      settings: {},
      originalSettings: {},
      path: '/tmp/system-settings.json',
    },
    systemDefaults: {
      settings: {},
      originalSettings: {},
      path: '/tmp/default-settings.json',
    },
    get user() {
      return (userSettingsFile ??= {
        settings: mockSettings.merged,
        originalSettings: structuredClone(mockSettings.merged),
        path: '/tmp/settings.json',
      });
    },
  };

  const mockModelsConfig = {
    syncAfterAuthRefresh: vi.fn(),
  };

  const mockConfig = {
    reloadModelProvidersConfig: vi.fn(),
    refreshAuth: vi.fn(),
    getContentGeneratorConfig: vi.fn().mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      apiKeyEnvKey: CODING_PLAN_ENV_KEY,
    }),
    getModel: vi.fn().mockReturnValue('qwen3.5-plus'),
    getModelsConfig: vi.fn(() => mockModelsConfig),
  };

  const mockAddItem = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    userSettingsFile = undefined;
    mockSettings.workspace.settings = {};
    mockSettings.workspace.originalSettings = {};
    const persistValue = (scope: SettingScope, key: string, value: unknown) => {
      const settingsFile = mockSettings.forScope(scope);
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    };
    mockSettings.setValue.mockReset().mockImplementation(persistValue);
    mockSettings.setValues
      .mockReset()
      .mockImplementation(
        (
          batch: Array<{ scope: SettingScope; key: string; value: unknown }>,
        ) => {
          for (const { scope, key, value } of batch)
            persistValue(scope, key, value);
        },
      );
    mockSettings.merged['modelProviders'] = {};
    mockSettings.merged[PROVIDER_METADATA_NS] = {};
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      apiKeyEnvKey: CODING_PLAN_ENV_KEY,
    });
    mockConfig.getModel.mockReturnValue('qwen3.5-plus');
    mockModelsConfig.syncAfterAuthRefresh.mockReset();
    delete process.env[CODING_PLAN_ENV_KEY];
    delete process.env[TOKEN_PLAN_ENV_KEY];
    vi.mocked(discoverProviderModels).mockResolvedValue(null);
  });

  // 【補足】ワークスペース設定でサブスクリプション認証が選ばれていても、プロバイダー更新の書き込みは
  // すべてユーザー（User）スコープに行い、ワークスペース設定には一切触れないことを確認する。
  // 更新・スキップ・後でのどの選択肢でも同じ（書き込み自体は 1 回以上発生していることも確認）。
  it.each(['update', 'skip', 'later'] as const)(
    'keeps global provider updates in User when the workspace owns a subscription selection (%s)',
    async (choice) => {
      mockSettings.workspace.settings = {
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name: 'subscription-model' },
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };
      mockSettings.merged[PROVIDER_METADATA_NS] = {
        [METADATA_KEY]: {
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          version: 'old-version-hash',
        },
      };
      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );
      await waitFor(() =>
        expect(result.current.providerUpdateRequest).toBeDefined(),
      );
      await result.current.providerUpdateRequest!.onConfirm(choice);
      expect(mockSettings.workspace.settings).toEqual({
        security: { auth: { selectedType: 'qwen-subscription' } },
        model: { name: 'subscription-model' },
      });
      for (const [scope] of mockSettings.setValue.mock.calls)
        expect(scope).toBe(SettingScope.User);
      for (const [writes] of mockSettings.setValues.mock.calls)
        for (const write of writes) expect(write.scope).toBe(SettingScope.User);
      expect(
        mockSettings.setValue.mock.calls.length +
          mockSettings.setValues.mock.calls.length,
      ).toBeGreaterThan(0);
    },
  );

  // 【補足】version が保存されていない＝組み込みプロバイダーからインストールしていないので、更新を提示しない。
  it('does not show update prompt when no version is stored', () => {
    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  // 【補足】保存済み version が現在のテンプレートと一致すれば最新なので提示しない。
  it('does not show update prompt when versions match', () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: chinaVersion,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  // 【補足】国際版エンドポイント（GLOBAL_BASE_URL）でインストールした場合、比較するテンプレートも
  // 保存済み baseUrl から作らなければならない。既定（中国版）URL で比較すると誤って「更新あり」になってしまう。
  it('uses the stored non-default base URL when versions match', () => {
    const globalTemplate = buildProviderTemplate(
      codingPlanProvider,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
      version: computeModelListVersion(globalTemplate),
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: globalTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  // 【補足】version が異なれば、追加・削除モデルの差分（diff）付きで更新を提示する。
  it('shows update prompt with structured diff when versions differ', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.providerLabel).toContain('Coding Plan');
    expect(entry?.diff).toBeDefined();
    expect(entry?.diff.currentModelAffected).toBe(false);
  });

  // 【補足】ユーザーが自分で追加したモデル（テンプレートに無い ID）は「削除予定」に含めない。
  // 更新はテンプレート由来のモデルだけを置き換え、ユーザー独自の設定は残す方針のため。
  it('excludes user-added custom models from the diff', async () => {
    mockConfig.getModel.mockReturnValue('my-custom-model');
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate,
        {
          id: 'my-custom-model',
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          envKey: CODING_PLAN_ENV_KEY,
          name: '[Coding Plan] my-custom-model',
        },
      ],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.diff.removed).not.toContain('my-custom-model');
    expect(entry?.diff.currentModelAffected).toBe(false);
  });

  // 【補足】テンプレートにモデルが増えた場合、その ID が diff.added に入ることを確認する。
  it('detects newly added built-in models when the template grows', async () => {
    // Simulate an older install that lacks the last built-in model.
    // 最後の組み込みモデルを持たない、古いインストール状態を再現する。
    const olderTemplate = chinaTemplate.slice(0, -1);
    const addedModelId = chinaTemplate[chinaTemplate.length - 1]!.id;
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: olderTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entry = result.current.providerUpdateRequest?.entries[0];
    expect(entry?.diff.added).toContain(addedModelId);
  });

  // 【補足】「更新」を選んだとき、テンプレート由来モデルの表示名や generationConfig は最新テンプレートで
  // 上書きされる一方、ユーザー独自モデル（customModel）と Responses API 用に上書きしたモデル（responsesModel）は
  // そのまま残ること、そして新しい version が保存されることを確認する。
  // また diff に 'fallbackModel' のような余計なキーが含まれないことも検証している。
  it('refreshes template fields and version while preserving custom model settings', async () => {
    const customModel = {
      id: 'my-custom-model',
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      envKey: CODING_PLAN_ENV_KEY,
      name: '[Coding Plan] my-custom-model',
      generationConfig: {
        contextWindowSize: 65536,
        samplingParams: { temperature: 0.2 },
      },
    };
    const responsesModel = {
      ...customModel,
      id: 'responses-only',
      wireApi: 'responses' as const,
    };
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate.map((model) => ({
          ...model,
          name: '[OLD LABEL] ' + model.id,
          generationConfig: { contextWindowSize: 262144 },
        })),
        customModel,
        responsesModel,
      ],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    expect(
      Object.keys(result.current.providerUpdateRequest!.entries[0]!.diff),
    ).not.toContain('fallbackModel');

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    const reloaded = mockConfig.reloadModelProvidersConfig.mock.calls[0][0];
    expect(
      reloaded[AuthType.USE_OPENAI].filter(
        (model: { id: string }) => model.id === 'responses-only',
      ),
    ).toEqual([responsesModel]);
    expect(reloaded[AuthType.USE_OPENAI]).toEqual(
      expect.arrayContaining([customModel, ...chinaTemplate]),
    );
    expect(mockSettings.user.originalSettings['modelProviders']).toEqual(
      reloaded,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      chinaVersion,
    );
    expect(
      mockSettings.user.originalSettings[PROVIDER_METADATA_NS],
    ).toMatchObject({ [METADATA_KEY]: { version: chinaVersion } });
  });

  // 【補足】更新を実行すると: メタデータ（baseUrl）を保存、モデル設定を再読み込み（reloadModelProvidersConfig）、
  // 使用中のプロバイダーなので認証をリフレッシュ（refreshAuth）する。ただし認証方式の選択
  // （security.auth.selectedType）は書き換えない。
  it('executes update when user confirms with "update"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [
        ...chinaTemplate,
        {
          id: 'custom-model',
          baseUrl: 'https://custom.example.com',
          envKey: 'CUSTOM_API_KEY',
        },
      ],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalled();
    });

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.baseUrl`,
      CODING_PLAN_CHINA_BASE_URL,
    );
    expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockConfig.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'security.auth.selectedType',
      expect.anything(),
    );
  });

  // 【補足】更新時も保存済みの国際版 baseUrl を保持し、そのテンプレートのバージョンを記録する。
  it('preserves the stored global base URL when updating', async () => {
    const globalTemplate = buildProviderTemplate(
      codingPlanProvider,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    const globalVersion = computeModelListVersion(globalTemplate);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: globalTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.baseUrl`,
      CODING_PLAN_GLOBAL_BASE_URL,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      globalVersion,
    );
  });

  // 【補足】2 つのプロバイダーをまとめて 1 つのダイアログで更新したとき、両方の version が保存されることを確認する。
  it('updates both provider metadata keys from a batched prompt', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest?.entries).toHaveLength(2);
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
      chinaVersion,
    );
    expect(mockSettings.setValue).toHaveBeenCalledWith(
      expect.anything(),
      `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.version`,
      tokenVersion,
    );
  });

  // 【補足】現在使っていない（非アクティブな）プロバイダーを更新しても、認証のリフレッシュや認証方式の変更は
  // 行わないことを確認する。同じ OpenAI 互換プロトコルで別プロバイダーを使っている場合と、Gemini など
  // 別プロトコルを使っている場合の 2 パターン。認証を触ると、使用中の接続が意図せず切り替わってしまう。
  it.each([
    {
      name: 'on the same protocol',
      activeConfig: {
        authType: AuthType.USE_OPENAI,
        baseUrl: TOKEN_PLAN_BASE_URL,
        apiKeyEnvKey: TOKEN_PLAN_ENV_KEY,
      },
    },
    {
      name: 'on a different protocol',
      activeConfig: {
        authType: AuthType.USE_GEMINI,
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKeyEnvKey: 'GEMINI_API_KEY',
      },
    },
  ])(
    'does not change auth when updating an inactive provider $name',
    async ({ activeConfig }) => {
      mockConfig.getContentGeneratorConfig.mockReturnValue(activeConfig);
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        METADATA_KEY
      ] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };

      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      await result.current.providerUpdateRequest!.onConfirm('update');

      expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
      expect(mockSettings.setValue).not.toHaveBeenCalledWith(
        expect.anything(),
        'security.auth.selectedType',
        expect.anything(),
      );
    },
  );

  // 【補足】起動直後で認証の初期化が終わっていない（getContentGeneratorConfig が undefined）ときは、
  // モデル設定の再読み込みだけ行い、refreshAuth は呼ばない（未初期化の状態で認証を走らせないため）。
  it('does not refresh auth before auth initialization completes', async () => {
    mockConfig.getContentGeneratorConfig.mockReturnValue(undefined as never);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    await result.current.providerUpdateRequest!.onConfirm('update');

    expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    expect(mockConfig.refreshAuth).not.toHaveBeenCalled();
  });

  // 【補足】更新時に env.<API キー名> を空文字などで上書きしないことを確認する。
  // 上書きすると、環境変数に設定済みの API キーが消えて認証できなくなる。
  it('does not overwrite existing env key with empty value', async () => {
    process.env[CODING_PLAN_ENV_KEY] = 'sk-sp-existing-key';
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalled();
    });

    const envCalls = mockSettings.setValue.mock.calls.filter(
      (call: unknown[]) =>
        typeof call[1] === 'string' && call[1].startsWith('env.'),
    );
    expect(envCalls).toHaveLength(0);
    expect(process.env[CODING_PLAN_ENV_KEY]).toBe('sk-sp-existing-key');
  });

  it('leaves the model selection alone when the previous model is gone', async () => {
    // Template updates do not carry a model-selection intent; even when the
    // current model is absent from the refreshed list the update must not
    // adopt the provider's default or touch model.name / model.baseUrl.
    // テンプレート更新には「モデル選択を変えたい」という意図は含まれない。現在のモデルが更新後の一覧に
    // 無くても、プロバイダーの既定モデルに切り替えたり model.name / model.baseUrl を書き換えたりしてはならない。
    // 【補足】refreshAuth のモックが getModel の戻り値を変えるのは、「認証リフレッシュで既定モデルに
    // 切り替わった」状況を再現し、それを設定に書き戻さないことを確かめるため。
    mockConfig.getModel.mockReturnValue('removed-model');
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };
    mockConfig.refreshAuth.mockImplementation(async () => {
      mockConfig.getModel.mockReturnValue('provider-default-model');
    });

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: 'Coding Plan configuration updated successfully.',
      },
      expect.any(Number),
    );
    expect(mockAddItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Model switched to'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】ユーザーが独自ゲートウェイの自分のモデルを使っている場合、組み込みプロバイダーを更新しても
  // そのモデル選択（model.name / model.baseUrl）を変えないことを確認する。
  // モデルが modelProviders に登録されている場合と、実行時設定にだけある場合の 2 パターン。
  it.each([
    { name: 'registered under the same protocol', registered: true },
    { name: 'provided by the active runtime config only', registered: false },
  ])('does not move the user off a model $name', async ({ registered }) => {
    const foreignModel = {
      id: 'my-own-model',
      baseUrl: 'https://my-own-gateway.example.com/v1',
      envKey: 'MY_OWN_KEY',
      name: '[Mine] my-own-model',
    };
    mockConfig.getModel.mockReturnValue('my-own-model');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: foreignModel.baseUrl,
      apiKeyEnvKey: foreignModel.envKey,
    });
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: registered
        ? [foreignModel, ...chinaTemplate]
        : chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
    expect(mockAddItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: 'Coding Plan configuration updated successfully.',
      },
      expect.any(Number),
    );
  });

  it('leaves the model selection alone across a multi-provider batch update', async () => {
    // The worst case reported in #8863: several providers update in one
    // confirmation, and each executeUpdate in the loop used to rewrite
    // model.name in turn — the last provider in registry order won,
    // regardless of the user's intent. Neither provider owns the current
    // model here, so the whole batch must leave the selection untouched.
    // #8863 で報告された最悪のケース: 1 回の確認で複数のプロバイダーが更新され、ループ内の各 executeUpdate が
    // 順番に model.name を書き換えていた — ユーザーの意図に関係なく、登録順で最後のプロバイダーが勝っていた。
    // ここではどちらのプロバイダーも現在のモデルを所有していないので、バッチ全体として選択に触れてはならない。
    const foreignModel = {
      id: 'my-own-model',
      baseUrl: 'https://my-own-gateway.example.com/v1',
      envKey: 'MY_OWN_KEY',
      name: '[Mine] my-own-model',
    };
    mockConfig.getModel.mockReturnValue('my-own-model');
    mockConfig.getContentGeneratorConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI,
      baseUrl: foreignModel.baseUrl,
      apiKeyEnvKey: foreignModel.envKey,
    });
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [foreignModel, ...chinaTemplate, ...tokenTemplate],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    expect(result.current.providerUpdateRequest!.entries.length).toBe(2);

    await result.current.providerUpdateRequest!.onConfirm('update');

    await waitFor(() => {
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        expect.anything(),
        `${PROVIDER_METADATA_NS}.${METADATA_KEY}.version`,
        chinaVersion,
      );
      expect(mockSettings.setValue).toHaveBeenCalledWith(
        expect.anything(),
        `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.version`,
        tokenVersion,
      );
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
  });

  it('leaves the selection alone even for the active provider in a mixed batch', async () => {
    // A batch mixing the ACTIVE provider (whose plan no longer offers the
    // current model) with an inactive one: since #8889 a template update
    // never applies the plan's model selection, so neither entry may touch
    // model.name — while both updates still run to completion. This pins
    // the batch-loop side of that invariant; the single-provider side is
    // pinned by 'leaves the model selection alone when the previous model
    // is gone' above.
    // アクティブなプロバイダー（そのプランではもう現在のモデルが提供されていない）と非アクティブなプロバイダーが
    // 混在するバッチ: #8889 以降、テンプレート更新はプランのモデル選択を適用しないので、どちらのエントリーも
    // model.name に触れてはならない — それでも両方の更新は最後まで実行される。これはその不変条件の
    // バッチループ側を固定するテスト。単一プロバイダー側は上の 'leaves the model selection alone when the
    // previous model is gone' で固定している。
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };
    // Default mock credentials point at Coding Plan, so only the first entry
    // is the active provider. The current model exists in neither template.
    // モックの既定の認証情報は Coding Plan を指しているので、アクティブなプロバイダーは最初のエントリーだけ。
    // 現在のモデルはどちらのテンプレートにも存在しない。
    mockConfig.getModel.mockReturnValue('removed-model');
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    expect(result.current.providerUpdateRequest!.entries.length).toBe(2);

    await result.current.providerUpdateRequest!.onConfirm('update');

    // Both entries ran to completion, regardless of provider order.
    // プロバイダーの順序に関係なく、両方のエントリーが最後まで実行された。
    await waitFor(() => {
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalledTimes(2);
    });

    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.name',
      expect.anything(),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalledWith(
      expect.anything(),
      'model.baseUrl',
      expect.anything(),
    );
    expect(mockModelsConfig.syncAfterAuthRefresh).not.toHaveBeenCalled();
  });

  // 【補足】組み込みモデルをユーザーが Responses API（wireApi: 'responses'）用に上書きしている場合、更新後も
  // その 1 件だけが残り（wireApi も維持）、Chat Completions 用の同じ ID のモデルが重複して追加されないこと。
  it('refreshes a built-in Responses override without adding a Chat route', async () => {
    const first = chinaTemplate[0]!;
    const responseModel = { ...first, wireApi: 'responses' as const };
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      openai: [responseModel, ...chinaTemplate.slice(1)],
    };
    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    await waitFor(() =>
      expect(result.current.providerUpdateRequest).toBeDefined(),
    );
    await result.current.providerUpdateRequest!.onConfirm('update');
    await waitFor(() =>
      expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled(),
    );
    const updated =
      mockConfig.reloadModelProvidersConfig.mock.calls[0][0]['openai'];
    expect(
      updated.filter((model: { id: string }) => model.id === first.id),
    ).toEqual([
      expect.objectContaining({ id: first.id, wireApi: 'responses' }),
    ]);
    expect(updated).toHaveLength(chinaTemplate.length);
  });

  // 【補足】「後で」を選んだときは更新を適用せず、先送り情報（postponedVersion / postponedServedModels /
  // postponedAt）だけを 1 回の一括書き込みで保存することを確認する。
  it('persists a cooldown (not a full update) when user chooses "later"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    // Pin Date.now so the persisted timestamp can be asserted exactly.
    // 保存されるタイムスタンプを厳密に検証できるよう、Date.now を固定する。
    const postponedAt = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(postponedAt);
    try {
      await result.current.providerUpdateRequest!.onConfirm('later');
    } finally {
      dateNowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    // "later" persists a postponement cooldown so the prompt does not reappear
    // on every launch, but it must not apply the update. The single batched
    // write also clears the other postponement mode so its old marker
    // cannot inherit the new timestamp.
    // 「後で」は先送りのクールダウンを保存して、起動のたびにプロンプトが再表示されないようにするが、
    // 更新を適用してはならない。1 回の一括書き込みでもう一方の先送りモード（postponedServedModels）も
    // 消去するので、その古い印が新しいタイムスタンプを引き継ぐことはない。
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith([
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedVersion`,
        value: chinaVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
    ]);
    expect(mockSettings.setValue).not.toHaveBeenCalled();
    expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
  });

  // 【補足】複数プロバイダーで「後で」を選んだとき、全プロバイダー分の先送り情報を 1 回の setValues
  // （一括書き込み）で保存することを確認する。分けて書くと途中で失敗した場合に状態が不揃いになる。
  it('later persists the cooldown for all providers in one batched write', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const postponedAt = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(postponedAt);
    try {
      await result.current.providerUpdateRequest!.onConfirm('later');
    } finally {
      dateNowSpy.mockRestore();
    }

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith([
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedVersion`,
        value: chinaVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedVersion`,
        value: tokenVersion,
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedServedModels`,
        value: [],
      },
      {
        scope: 'User',
        key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.postponedAt`,
        value: postponedAt,
      },
    ]);
  });

  // 【補足】設定ファイルが読み取り専用などで保存に失敗しても、ダイアログは閉じ、エラーを履歴に表示する。
  // 閉じないとユーザーがダイアログから抜けられなくなる。
  it('surfaces an error but still dismisses when persisting the cooldown fails', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    mockSettings.setValues.mockImplementationOnce(() => {
      throw new Error('settings file is read-only');
    });

    await result.current.providerUpdateRequest!.onConfirm('later');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('settings file is read-only'),
      }),
      expect.any(Number),
    );
  });

  it('does not show prompt while the "later" cooldown is active', () => {
    // Pin Date.now on the read side: 23h elapsed is still inside the 24h
    // cooldown. Together with the 25h expiry test this pins the duration.
    // 読み取り側で Date.now を固定する: 23 時間経過はまだ 24 時間のクールダウン内。
    // 25 時間で期限切れになるテストと合わせて、クールダウンの長さを固定する。
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        METADATA_KEY
      ] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
        postponedVersion: chinaVersion,
        postponedAt: now - 23 * 60 * 60 * 1000,
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: chinaTemplate,
      };

      const { result } = renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );

      expect(result.current.providerUpdateRequest).toBeUndefined();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('shows prompt again after the "later" cooldown expires', async () => {
    // Pin Date.now on the read side: 25h elapsed is past the 24h cooldown.
    // 読み取り側で Date.now を固定する: 25 時間経過は 24 時間のクールダウンを過ぎている。
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: chinaVersion,
      postponedAt: now - 25 * 60 * 60 * 1000,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    dateNowSpy.mockRestore();

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  it('shows prompt when the clock stepped backward after postponement', async () => {
    // A backward clock jump makes the elapsed time negative; the cooldown must
    // be treated as expired rather than suppressing the prompt until the wall
    // clock catches up with postponedAt.
    // 時計が過去に戻ると経過時間がマイナスになる。この場合クールダウンは期限切れとして扱わなければならず、
    // 壁時計が postponedAt に追いつくまでプロンプトを抑止し続けてはならない。
    const now = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: chinaVersion,
      postponedAt: now + 60 * 60 * 1000,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );
    dateNowSpy.mockRestore();

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  // 【補足】先送りしたのが古い版（postponedVersion が現在と違う）なら、クールダウン中でもすぐ提示する。
  it('shows prompt for a newer version despite an active "later" cooldown', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      postponedVersion: 'stale-postponed-hash',
      postponedAt: Date.now(),
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  // 【補足】「スキップ」では ignoredVersion に現在の版を保存し、更新（設定の再読み込み）は行わない。
  it('persists ignoredVersion when user chooses "skip"', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('skip');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.ignoredVersion`,
          value: chinaVersion,
        },
      ]),
    );
    expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
  });

  // 【補足】スキップ済みの版と現在の版が同じなら、以後この版については提示しない。
  it('does not show prompt when currentVersion matches ignoredVersion', () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      ignoredVersion: chinaVersion,
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    expect(result.current.providerUpdateRequest).toBeUndefined();
  });

  // 【補足】複数プロバイダーに更新があれば、1 つのダイアログにまとめて提示する（エントリーが 2 件）。
  it('batches multiple provider updates into a single prompt', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };
    mockConfig.refreshAuth.mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    const entries = result.current.providerUpdateRequest!.entries;
    expect(entries.length).toBe(2);

    const labels = entries.map((e) => e.providerLabel);
    expect(labels).toContain('Coding Plan');
    expect(labels).toContain('Token Plan');
  });

  // 【補足】まとめて提示された状態でスキップすると、全プロバイダーの ignoredVersion を 1 回の一括書き込みで保存する。
  it('skip persists ignoredVersion for all providers in batch', async () => {
    const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
      string,
      unknown
    >;
    metadataNs[METADATA_KEY] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    metadataNs[TOKEN_METADATA_KEY] = {
      baseUrl: TOKEN_PLAN_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });

    await result.current.providerUpdateRequest!.onConfirm('skip');

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });
    expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
    expect(mockSettings.setValues).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${METADATA_KEY}.ignoredVersion`,
          value: chinaVersion,
        },
        {
          scope: SettingScope.User,
          key: `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.ignoredVersion`,
          value: tokenVersion,
        },
      ]),
    );
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  // 【補足】スキップの保存に失敗しても onConfirm は reject せず（呼び出し元の UI で未処理例外にならない）、
  // エラーを履歴に表示することを確認する。
  it('reports a failed skip write instead of rejecting', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
    mockSettings.setValues.mockImplementationOnce(() => {
      throw new Error('EROFS: read-only file system');
    });

    await expect(
      result.current.providerUpdateRequest!.onConfirm('skip'),
    ).resolves.toBeUndefined();
    expect(mockAddItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('EROFS'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】スキップしたのが古い版なら、新しい版が出たときに再び提示する。
  it('shows prompt again when a newer version supersedes ignoredVersion', async () => {
    (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
      METADATA_KEY
    ] = {
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      version: 'old-version-hash',
      ignoredVersion: 'stale-ignored-hash',
    };
    mockSettings.merged['modelProviders'] = {
      [AuthType.USE_OPENAI]: chinaTemplate,
    };

    const { result } = renderHook(() =>
      useProviderUpdates(
        mockSettings as never,
        mockConfig as never,
        mockAddItem,
      ),
    );

    await waitFor(() => {
      expect(result.current.providerUpdateRequest).toBeDefined();
    });
  });

  // 【補足】モデル探索（model discovery）: 保存済み API キーで /models API を呼び、そのキーで実際に
  // 使えるモデルだけに更新内容を絞り込む機能のテスト群。ここでは Token Plan を対象にする。
  // discoverProviderModels はモックで、mockResolvedValue で「API が返したモデル一覧」を、
  // null（beforeEach の既定）で「探索失敗」を表す。
  // 用語: served（提供されている）= キーで利用可能なモデル、retained（保持）= 提供されていないが
  // ユーザーが選択中なので残しているモデル。
  describe('model discovery', () => {
    // A Personal-edition key is not served the Team-only models.
    // Personal 版のキーには、Team 限定のモデルは提供されない。
    // 【補足】unservedIds が「このキーに提供されないモデル」、servedSpecs / servedTemplate / servedRecord が
    // 「提供されるモデル」の探索結果・テンプレート・記録用（ソート済み ID 配列）を表す。
    const unservedIds = ['kimi-k2.6', 'glm-5'];
    const servedSpecs = tokenPlanProvider
      .models!.filter((model) => !unservedIds.includes(model.id))
      .map((model) => ({ id: model.id }));

    const servedTemplate = tokenTemplate.filter(
      (model) => !unservedIds.includes(model.id),
    );

    const servedRecord = servedSpecs.map((model) => model.id).sort();

    // Every settings write, single or batched.
    // 単発・一括を問わず、すべての設定書き込み。
    // 【補足】setValue と setValues の呼び出しを {key, value} の配列に平らにして、検証しやすくするヘルパー。
    // 下の metadataKey / storedMetadata / settleDiscovery / setUpTokenPlanUpdate / installedIds も同様の補助関数:
    //   - settleDiscovery: setTimeout(0) を 1 回待ち、探索の非同期処理を進める。
    //   - setUpTokenPlanUpdate: Token Plan の古い version と、インストール済みモデル・選択中モデルを設定してフックを起動する。
    //   - installedIds: 最後の reloadModelProvidersConfig に渡されたモデル ID 一覧（実際にインストールされた内容）。
    const writes = () => [
      ...mockSettings.setValue.mock.calls.map(([, key, value]) => ({
        key,
        value,
      })),
      ...mockSettings.setValues.mock.calls.flatMap(([batch]) =>
        (batch as Array<{ key: string; value: unknown }>).map(
          ({ key, value }) => ({ key, value }),
        ),
      ),
    ];
    const metadataKey = (field: string) =>
      `${PROVIDER_METADATA_NS}.${TOKEN_METADATA_KEY}.${field}`;
    const storedMetadata = () =>
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        TOKEN_METADATA_KEY
      ] as Record<string, unknown>;
    const settleDiscovery = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };

    const setUpTokenPlanUpdate = (
      currentModel = 'qwen3.7-plus',
      installed = tokenTemplate,
      metadata: Record<string, unknown> = {},
    ) => {
      (mockSettings.merged[PROVIDER_METADATA_NS] as Record<string, unknown>)[
        TOKEN_METADATA_KEY
      ] = {
        baseUrl: TOKEN_PLAN_BASE_URL,
        version: 'old-version-hash',
        ...metadata,
      };
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: installed,
      };
      mockConfig.getModel.mockReturnValue(currentModel);
      return renderHook(() =>
        useProviderUpdates(
          mockSettings as never,
          mockConfig as never,
          mockAddItem,
        ),
      );
    };

    const installedIds = () =>
      (
        mockConfig.reloadModelProvidersConfig.mock.lastCall![0][
          AuthType.USE_OPENAI
        ] as Array<{ id: string }>
      ).map((model) => model.id);

    // 【補足】探索は保存済みの baseUrl（ここでは国際版）と保存済み API キーで行うことを確認する。
    it('discovers models at the stored international endpoint', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-global';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const { result } = setUpTokenPlanUpdate(
        'qwen3.7-plus',
        buildProviderTemplate(tokenPlanProvider, TOKEN_PLAN_GLOBAL_BASE_URL),
        { baseUrl: TOKEN_PLAN_GLOBAL_BASE_URL },
      );
      await waitFor(() =>
        expect(result.current.providerUpdateRequest).toBeDefined(),
      );
      expect(discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: TOKEN_PLAN_GLOBAL_BASE_URL,
          apiKey: 'sk-sp-global',
        }),
      );
    });

    // 【補足】探索処理が想定外の例外で失敗した場合、エラーを 1 回だけ履歴に表示し、ダイアログは出さず、
    // 未処理の Promise 拒否（unhandledRejection）も発生させないことを確認する。
    // process.on('unhandledRejection') で拒否を拾い、空であることを検証している。
    it('reports an unexpected discovery-chain rejection', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockRejectedValueOnce(
        new Error('unexpected discovery failure'),
      );
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const { result } = setUpTokenPlanUpdate();
        await waitFor(() =>
          expect(mockAddItem).toHaveBeenCalledWith(
            {
              type: 'error',
              text: expect.stringContaining('unexpected discovery failure'),
            },
            expect.any(Number),
          ),
        );
        await settleDiscovery();
        expect(mockAddItem).toHaveBeenCalledTimes(1);
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    // 【補足】探索結果に含まれる組み込みモデルだけをインストールする。組み込みでない ID（qwen-image-2.0）は
    // 無視し、提供されていない組み込みモデル（unservedIds）は diff.removed に入る。
    it('installs only the built-in models served to the stored key', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue([
        ...servedSpecs,
        { id: 'qwen-image-2.0' },
      ]);

      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: TOKEN_PLAN_BASE_URL,
          apiKey: 'sk-sp-personal',
          signal: expect.any(AbortSignal),
        }),
      );
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: unservedIds,
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(servedSpecs.map((model) => model.id));
      expect(writes()).toContainEqual({
        key: metadataKey('version'),
        value: tokenVersion,
      });
    });

    // 【補足】現在選択中のモデル（kimi-k2.6）が /models に無くても削除しない（使用中のモデルを突然消さないため）。
    // 提供されていない他のモデル（glm-5）だけを削除対象にする。
    it('keeps the current model when /models does not list it', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('kimi-k2.6');

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: ['glm-5'],
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('kimi-k2.6');
      expect(installedIds()).not.toContain('glm-5');
    });

    // 【補足】絞り込み後の内容がインストール済みと同じなら、ダイアログは出さずに version と servedModels だけを
    // 記録する（ユーザーに意味のない確認をさせない）。
    it('records the version without prompting when nothing changes for the key', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', servedTemplate);

      await waitFor(() => {
        expect(writes()).toContainEqual({
          key: metadataKey('version'),
          value: tokenVersion,
        });
      });
      expect(writes()).toContainEqual({
        key: metadataKey('servedModels'),
        value: servedRecord,
      });
      expect(result.current.providerUpdateRequest).toBeUndefined();
      expect(mockConfig.reloadModelProvidersConfig).not.toHaveBeenCalled();
    });

    // 【補足】モデル ID の増減が無くても、テンプレートの中身（表示名など）が変わっていれば更新を提示する。
    it('still prompts when a served model template changed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const [first, ...rest] = servedTemplate;

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', [
        { ...first!, name: 'stale name' },
        ...rest,
      ]);

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: [],
        currentModelAffected: false,
      });
    });

    // 【補足】Coding Plan（探索不要）の確認ダイアログが表示中に Token Plan の探索が終わった場合、
    // Token Plan のダイアログはキューに入り、最初のダイアログに答えた後で表示されることを確認する。
    // 引数 discoveryFirst が true なら「回答前に探索完了」、false なら「回答後に探索完了」のケース。
    // また同じダイアログに 2 回答えても、2 回目でキュー内のダイアログが消されないことも検証する。
    it.each([true, false])(
      'queues discovery when it finishes before the first answer: %s',
      async (discoveryFirst) => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        let resolveDiscovery!: (models: Array<{ id: string }>) => void;
        vi.mocked(discoverProviderModels).mockReturnValue(
          new Promise((resolve) => {
            resolveDiscovery = resolve;
          }),
        );
        const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
          string,
          unknown
        >;
        metadataNs[METADATA_KEY] = {
          baseUrl: CODING_PLAN_CHINA_BASE_URL,
          version: 'old-version-hash',
        };
        metadataNs[TOKEN_METADATA_KEY] = {
          baseUrl: TOKEN_PLAN_BASE_URL,
          version: 'old-version-hash',
        };
        mockSettings.merged['modelProviders'] = {
          [AuthType.USE_OPENAI]: [...chinaTemplate, ...tokenTemplate],
        };

        const { result } = renderHook(() =>
          useProviderUpdates(
            mockSettings as never,
            mockConfig as never,
            mockAddItem,
          ),
        );

        const labels = () =>
          result.current.providerUpdateRequest?.entries.map(
            (entry) => entry.providerLabel,
          );
        await waitFor(() => {
          expect(labels()).toEqual(['Coding Plan']);
        });

        if (discoveryFirst) {
          resolveDiscovery(servedSpecs);
          await settleDiscovery();
          expect(labels()).toEqual(['Coding Plan']);
        }

        // Two Escapes in one input chunk answer the same request twice; the
        // second call must not dismiss the queued prompt.
        // 1 回の入力チャンクに Esc が 2 回含まれると、同じ要求に 2 回答えることになる。
        // 2 回目の呼び出しでキュー内のプロンプトを閉じてはならない。
        const { id, onConfirm } = result.current.providerUpdateRequest!;
        await act(async () => {
          await onConfirm('later');
          await onConfirm('later');
        });
        if (!discoveryFirst) {
          expect(labels()).toBeUndefined();
          resolveDiscovery(servedSpecs);
        }

        await waitFor(() => {
          expect(labels()).toEqual(['Token Plan']);
        });
        expect(mockSettings.setValues).toHaveBeenCalledTimes(1);
        expect(result.current.providerUpdateRequest!.id).not.toBe(id);
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      },
    );

    // 【補足】探索に失敗したら（モックの既定 null）、絞り込まずに組み込みモデル全部をインストールし、
    // 古い servedModels の記録は消す（不確かな情報を残さないため）。
    it('falls back to the full built-in list when discovery fails', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
        servedModels: servedRecord,
      });

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).toHaveBeenCalled();
      expect(
        result.current.providerUpdateRequest!.entries[0]!.diff.removed,
      ).toEqual([]);

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(
        tokenPlanProvider.models!.map((model) => model.id),
      );
      expect(writes()).toContainEqual({
        key: metadataKey('servedModels'),
        value: undefined,
      });
      expect(storedMetadata()['servedModels']).toBeUndefined();
    });

    // 【補足】探索の最中にユーザーがモデルを切り替えた（glm-5 を選択）場合、探索完了時点の選択を使って
    // そのモデルを残すことを確認する。探索開始時点の選択を使うと、選び直したモデルが消えてしまう。
    it('keeps a model selected while discovery is in flight', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      let resolveDiscovery!: (models: Array<{ id: string }>) => void;
      vi.mocked(discoverProviderModels).mockReturnValue(
        new Promise((resolve) => {
          resolveDiscovery = resolve;
        }),
      );

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus');
      await waitFor(() => {
        expect(discoverProviderModels).toHaveBeenCalled();
      });
      mockConfig.getModel.mockReturnValue('glm-5');
      resolveDiscovery(servedSpecs);

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
        added: [],
        removed: ['kimi-k2.6'],
        currentModelAffected: false,
      });

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('glm-5');
    });

    // 【補足】ダイアログ表示後、「更新」を押すまでの間に選択が変わった場合も、押した時点の選択モデルを残す。
    it('keeps the model selected when the update is confirmed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus');
      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      mockConfig.getModel.mockReturnValue('glm-5');

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toContain('glm-5');
      expect(installedIds()).not.toContain('kimi-k2.6');
    });

    // 【補足】探索結果に組み込みモデルが 1 つも無い（組織独自の別名だけ等）場合は、空のインストールにせず
    // 組み込みモデル全部にフォールバックする。
    it('falls back to the full built-in list when no served model is built in', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue([
        { id: 'org-alias-1' },
      ]);

      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(
        result.current.providerUpdateRequest!.entries[0]!.diff.removed,
      ).toEqual([]);

      await result.current.providerUpdateRequest!.onConfirm('update');

      await waitFor(() => {
        expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
      });
      expect(installedIds()).toEqual(
        tokenPlanProvider.models!.map((model) => model.id),
      );
    });

    // 【補足】Responses API 用に上書きして保存された組み込みモデルも「インストール済み」と数え、不要な提示をしない。
    it('counts a built-in stored on the Responses wire as installed', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
      const [first, ...rest] = servedTemplate;

      const { result } = setUpTokenPlanUpdate('qwen3.7-plus', [
        { ...first!, wireApi: 'responses' },
        ...rest,
      ]);

      await waitFor(() => {
        expect(writes()).toContainEqual({
          key: metadataKey('version'),
          value: tokenVersion,
        });
      });
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });

    // 【補足】あるプロバイダー（Token Plan）の version 記録が失敗しても、エラーを表示したうえで
    // 他のプロバイダー（Coding Plan）の更新提示は続ける。未処理の Promise 拒否も起こさない。
    it('reports a failed version write and still prompts the other providers', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      process.env[CODING_PLAN_ENV_KEY] = 'sk-sp-coding';
      vi.mocked(discoverProviderModels).mockImplementation(
        async ({ baseUrl }) =>
          baseUrl === TOKEN_PLAN_BASE_URL
            ? servedSpecs
            : codingPlanProvider.models!.map((model) => ({ id: model.id })),
      );
      mockSettings.setValues.mockImplementationOnce(
        (batch: Array<{ key: string }>) => {
          if (batch.some((write) => write.key === metadataKey('version'))) {
            throw new Error('EROFS: read-only file system');
          }
        },
      );
      const metadataNs = mockSettings.merged[PROVIDER_METADATA_NS] as Record<
        string,
        unknown
      >;
      metadataNs[METADATA_KEY] = {
        baseUrl: CODING_PLAN_CHINA_BASE_URL,
        version: 'old-version-hash',
      };
      metadataNs[TOKEN_METADATA_KEY] = {
        baseUrl: TOKEN_PLAN_BASE_URL,
        version: 'old-version-hash',
      };
      // Token Plan has nothing to change; Coding Plan gains its last model.
      // Token Plan は変更なし。Coding Plan には最後のモデルが追加される。
      mockSettings.merged['modelProviders'] = {
        [AuthType.USE_OPENAI]: [
          ...chinaTemplate.slice(0, -1),
          ...servedTemplate,
        ],
      };
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        const { result } = renderHook(() =>
          useProviderUpdates(
            mockSettings as never,
            mockConfig as never,
            mockAddItem,
          ),
        );

        await waitFor(() => {
          expect(
            result.current.providerUpdateRequest?.entries.map(
              (entry) => entry.providerLabel,
            ),
          ).toEqual(['Coding Plan']);
        });
        expect(mockAddItem).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'error',
            text: expect.stringContaining('EROFS'),
          }),
          expect.any(Number),
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    // 【補足】探索中にフックがアンマウントされたら（画面が閉じられた等）、探索完了後に設定を書いたり
    // ダイアログを出したりしない。アンマウント後の副作用は予期しない書き込みの原因になる。
    it('does not record or prompt after the hook unmounts', async () => {
      process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
      let resolveDiscovery!: (models: Array<{ id: string }>) => void;
      vi.mocked(discoverProviderModels).mockReturnValue(
        new Promise((resolve) => {
          resolveDiscovery = resolve;
        }),
      );

      const { result, unmount } = setUpTokenPlanUpdate(
        'qwen3.7-plus',
        servedTemplate,
      );
      await waitFor(() => {
        expect(discoverProviderModels).toHaveBeenCalled();
      });
      unmount();
      resolveDiscovery(servedSpecs);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(writes().map((write) => write.key)).not.toContain(
        metadataKey('version'),
      );
      expect(result.current.providerUpdateRequest).toBeUndefined();
    });

    // 【補足】version が最新（up-to-date）の場合でも、API キーで提供されるモデルの集合（served set）が
    // 変わっていれば提示する、という「提供モデル再確認」の振る舞いのテスト群。
    describe('up-to-date install', () => {
      // 【補足】スキップ後に設定を実際に再読み込み（LoadedSettings を作り直す）しても、ユーザースコープで消去した
      // 先送り・保持の記録が、ワークスペース等の別スコープから復活しないことを確認する（tombstone の検証）。
      // JSON 文字列化して読み戻すことで、undefined が消える実際の保存形式を再現している。
      it('does not inherit cleared user markers after a workspace skip is reloaded', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const installed = tokenTemplate.filter(
          (model) => model.id !== 'kimi-k2.6',
        );
        mockSettings.workspace.settings = {
          modelProviders: { [AuthType.USE_OPENAI]: installed },
        };
        mockSettings.workspace.originalSettings = structuredClone(
          mockSettings.workspace.settings,
        );
        const first = setUpTokenPlanUpdate('qwen3.7-plus', installed, {
          version: tokenVersion,
          servedModels: servedRecord,
          retainedModels: ['glm-5'],
          postponedServedModels: tokenTemplate.map((model) => model.id).sort(),
          postponedVersion: tokenVersion,
          postponedAt: Date.now() - 1000,
        });
        try {
          await waitFor(() =>
            expect(first.result.current.providerUpdateRequest).toBeDefined(),
          );
          await act(async () =>
            first.result.current.providerUpdateRequest!.onConfirm('skip'),
          );
          first.unmount();
          const file = (settings: object): SettingsFile => {
            const persisted = JSON.parse(
              JSON.stringify(settings),
            ) as SettingsFile['settings'];
            return {
              path: '/tmp/provider-update-readback.json',
              settings: persisted,
              originalSettings: structuredClone(persisted),
            };
          };
          const reloaded = new LoadedSettings(
            file({}),
            file({}),
            file(mockSettings.user.originalSettings),
            file(mockSettings.workspace.originalSettings),
            true,
            new Set(),
          );
          const metadata = (reloaded.merged as Record<string, unknown>)[
            PROVIDER_METADATA_NS
          ] as Record<string, Record<string, unknown>>;
          expect(metadata[TOKEN_METADATA_KEY]!['retainedModels']).toEqual([]);
          expect(
            metadata[TOKEN_METADATA_KEY]!['postponedServedModels'],
          ).toEqual([]);
          expect(metadata[TOKEN_METADATA_KEY]!['postponedVersion']).toBe('');
          const next = renderHook(() =>
            useProviderUpdates(reloaded, mockConfig as never, mockAddItem),
          );
          await settleDiscovery();
          expect(next.result.current.providerUpdateRequest).toBeUndefined();
        } finally {
          first.unmount();
          mockSettings.workspace.settings = {};
          mockSettings.workspace.originalSettings = {};
        }
      });

      // 【補足】探索結果に従うとインストール済みの組み込みモデルが 0 件になってしまう場合は、何も変更せず、
      // 提示もせず、書き込みもしない。起動を 2 回繰り返しても同じであること（毎回催促しない）を確認する。
      it('keeps the install when discovery would remove its last built-in', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!,
        );
        const onlyModel = tokenTemplate.filter((model) => model.id === 'glm-5');
        const first = setUpTokenPlanUpdate('other-provider-model', onlyModel, {
          version: tokenVersion,
        });
        await waitFor(() =>
          expect(storedMetadata()['servedModels']).toHaveLength(
            tokenTemplate.length,
          ),
        );
        expect(first.result.current.providerUpdateRequest).toBeUndefined();
        first.unmount();
        const metadata = structuredClone(storedMetadata());
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        mockSettings.setValues.mockClear();
        for (let launch = 0; launch < 2; launch++) {
          const next = setUpTokenPlanUpdate(
            'other-provider-model',
            onlyModel,
            metadata,
          );
          await settleDiscovery();
          expect(next.result.current.providerUpdateRequest).toBeUndefined();
          expect(mockAddItem).not.toHaveBeenCalled();
          expect(writes()).toEqual([]);
          expect(mockSettings.merged['modelProviders']).toEqual({
            [AuthType.USE_OPENAI]: onlyModel,
          });
          next.unmount();
        }
      });

      // 【補足】選択中のため保持していたモデル（retainedModels）について、ユーザーが別モデルに切り替えた後の起動で
      // 再確認を提示し、そこで 'update' / 'skip' を選んだら保持記録を消して、以後は提示しないことを確認する。
      // 1 回目: glm-5 選択中に探索 → 確定時に kimi-k2.6 に変更 → 両方が retained になる。
      // 2 回目: 別モデル選択中なので retained の 2 つが削除候補として提示される。
      // 3 回目: 回答済みなので提示されない。
      it.each(['update', 'skip'] as const)(
        'rechecks retained models after switching away, then honors %s',
        async (choice) => {
          process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
          vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
          const first = setUpTokenPlanUpdate('glm-5');
          await waitFor(() =>
            expect(first.result.current.providerUpdateRequest).toBeDefined(),
          );
          // Both the discovery-time and confirm-time selections are preserved.
          // 探索時点と確定時点の両方の選択モデルが保持される。
          mockConfig.getModel.mockReturnValue('kimi-k2.6');
          await act(async () =>
            first.result.current.providerUpdateRequest!.onConfirm('update'),
          );
          expect(storedMetadata()['retainedModels']).toEqual([
            'glm-5',
            'kimi-k2.6',
          ]);
          expect(storedMetadata()['servedModels']).toEqual(servedRecord);
          first.unmount();
          const second = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            tokenTemplate,
            structuredClone(storedMetadata()),
          );
          await waitFor(() =>
            expect(second.result.current.providerUpdateRequest).toBeDefined(),
          );
          expect(
            second.result.current.providerUpdateRequest!.entries[0]!.diff
              .removed,
          ).toEqual(unservedIds);
          await act(async () =>
            second.result.current.providerUpdateRequest!.onConfirm(choice),
          );
          expect(storedMetadata()['retainedModels']).toEqual([]);
          if (choice === 'update')
            expect(installedIds()).toEqual(
              servedSpecs.map((model) => model.id),
            );
          second.unmount();
          const third = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'update' ? servedTemplate : tokenTemplate,
            structuredClone(storedMetadata()),
          );
          await settleDiscovery();
          expect(third.result.current.providerUpdateRequest).toBeUndefined();
        },
      );

      // 【補足】最新版でも、選択中のモデルが提供外なら retained として記録だけして提示しない。
      // 同じ選択のままなら次回も提示せず、選択が変わったら削除候補として提示する。
      it('records a retained selection without prompting until the selection changes', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const installed = tokenTemplate.filter(
          (model) => model.id !== 'kimi-k2.6',
        );
        const first = setUpTokenPlanUpdate('glm-5', installed, {
          version: tokenVersion,
        });
        await waitFor(() =>
          expect(storedMetadata()['retainedModels']).toEqual(['glm-5']),
        );
        expect(first.result.current.providerUpdateRequest).toBeUndefined();
        first.unmount();
        const same = setUpTokenPlanUpdate(
          'glm-5',
          installed,
          structuredClone(storedMetadata()),
        );
        await settleDiscovery();
        expect(same.result.current.providerUpdateRequest).toBeUndefined();
        same.unmount();
        const changed = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          installed,
          structuredClone(storedMetadata()),
        );
        await waitFor(() =>
          expect(changed.result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          changed.result.current.providerUpdateRequest!.entries[0]!.diff
            .removed,
        ).toEqual(['glm-5']);
      });

      // 【補足】以前に提供モデル集合の確認を「後で」にしていた記録が、update / skip / 変化なし（noop）の
      // いずれの場合にも消去されることを確認する。その後キーが変わって提供モデルが変わると、改めて提示される。
      it.each(['update', 'skip', 'noop'] as const)(
        'clears a previous served-set postponement after %s',
        async (choice) => {
          process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
          const nextSpecs = tokenPlanProvider.models!.filter(
            (model) => model.id !== 'glm-5',
          );
          const nextTemplate = tokenTemplate.filter(
            (model) => model.id !== 'glm-5',
          );
          vi.mocked(discoverProviderModels).mockResolvedValue(nextSpecs);
          const first = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'noop' ? nextTemplate : tokenTemplate,
            {
              version: tokenVersion,
              servedModels: servedRecord,
              postponedServedModels: servedRecord,
              postponedVersion: tokenVersion,
              postponedAt: Date.now() - 1000,
            },
          );
          if (choice === 'noop') {
            await waitFor(() =>
              expect(storedMetadata()['servedModels']).toHaveLength(
                nextTemplate.length,
              ),
            );
            expect(first.result.current.providerUpdateRequest).toBeUndefined();
          } else {
            await waitFor(() =>
              expect(first.result.current.providerUpdateRequest).toBeDefined(),
            );
            await act(async () =>
              first.result.current.providerUpdateRequest!.onConfirm(choice),
            );
          }
          expect(storedMetadata()['postponedServedModels']).toEqual([]);
          expect(storedMetadata()['postponedAt']).toBeUndefined();
          expect(storedMetadata()['postponedVersion']).toBe('');
          first.unmount();
          vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
          const next = setUpTokenPlanUpdate(
            'qwen3.7-plus',
            choice === 'skip' ? tokenTemplate : nextTemplate,
            structuredClone(storedMetadata()),
          );
          await waitFor(() =>
            expect(next.result.current.providerUpdateRequest).toBeDefined(),
          );
          expect(
            next.result.current.providerUpdateRequest!.entries[0]!.diff.removed,
          ).toEqual(choice === 'skip' ? unservedIds : ['kimi-k2.6']);
        },
      );

      // 【補足】version をスキップ済みでも、提供モデル集合の確認は別扱いで行う（スキップは版に対するもの）。
      it('rechecks the served set even when the current version was skipped', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          ignoredVersion: tokenVersion,
        });
        await waitFor(() =>
          expect(result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      });

      // 【補足】提供モデル集合の先送りも 24 時間のクールダウンが過ぎたら再提示する。
      it('prompts again after the served-set postponement expires', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);
        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: servedRecord,
          postponedAt: Date.now() - 25 * 60 * 60 * 1000,
        });
        await waitFor(() =>
          expect(result.current.providerUpdateRequest).toBeDefined(),
        );
        expect(
          result.current.providerUpdateRequest!.entries[0]!.diff.removed,
        ).toEqual(unservedIds);
      });

      // 【補足】以前の更新で（探索なしに）入った提供外モデルを、提供モデル再確認で削除できることを確認する。
      it('removes unserved models installed by an earlier update', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: [],
          removed: unservedIds,
          currentModelAffected: false,
        });

        await result.current.providerUpdateRequest!.onConfirm('update');

        await waitFor(() => {
          expect(mockConfig.reloadModelProvidersConfig).toHaveBeenCalled();
        });
        expect(installedIds()).toEqual(servedSpecs.map((model) => model.id));
        expect(writes()).toContainEqual({
          key: metadataKey('servedModels'),
          value: servedRecord,
        });
      });

      it('offers newly served models after the key changes', async () => {
        // Recorded for a Personal key; a Team key is now served everything.
        // 記録は Personal キーのときのもの。現在は Team キーなので全モデルが提供される。
        // 【補足】新たに提供されたモデル（unservedIds）が diff.added として提示されることを確認する。
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!.map((model) => ({ id: model.id })),
        );

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: unservedIds,
          removed: [],
          currentModelAffected: false,
        });
      });

      // 【補足】提供モデル集合が前回記録と同じなら、提示も書き込みもしない。
      it('does not prompt when the served models are unchanged', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(writes()).toEqual([]);
      });

      // 【補足】記録がまだ無く、インストール内容とも差が無ければ、servedModels を記録するだけで提示しない。
      it('records the served models without prompting when nothing changes', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate,
          { version: tokenVersion },
        );

        await waitFor(() => {
          expect(writes()).toContainEqual({
            key: metadataKey('servedModels'),
            value: servedRecord,
          });
        });
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      // 【補足】最新版で探索に失敗したら、判断材料が無いので提示しない。
      it('does not prompt when discovery fails', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          servedModels: servedRecord,
        });

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      // 【補足】提供モデル再確認での「スキップ」は、version を ignoredVersion にするのではなく、
      // 現在の提供モデル集合を servedModels として受け入れる（次回はその集合からの差分だけを見る）。
      it('skip accepts the served models instead of ignoring the version', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        await result.current.providerUpdateRequest!.onConfirm('skip');

        expect(writes()).toContainEqual({
          key: metadataKey('servedModels'),
          value: servedRecord,
        });
        expect(writes().map((write) => write.key)).not.toContain(
          metadataKey('ignoredVersion'),
        );
      });
      it('does not offer a served model the user left out', async () => {
        // No recorded check yet, e.g. right after /auth or an older update.
        // まだ確認の記録が無い（例: /auth 直後や古い版での更新後）。
        // 【補足】記録が無いときは「ユーザーが /auth で意図的に外したモデル」かもしれないので、提供されていても追加候補にしない。
        // servedModels だけ記録し、version は書き換えず、ダイアログも出さない。
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate.filter((model) => model.id !== 'qwen3.6-plus'),
          { version: tokenVersion },
        );

        await waitFor(() => {
          expect(writes()).toContainEqual({
            key: metadataKey('servedModels'),
            value: servedRecord,
          });
        });
        expect(result.current.providerUpdateRequest).toBeUndefined();
        expect(writes().map((write) => write.key)).not.toContain(
          metadataKey('version'),
        );
      });

      // 【補足】前回確認以降に新しく提供されたモデルだけを追加候補にする。ユーザーが自分で外したモデル
      // （qwen3.6-plus）は、前回も提供されていたので候補にしない。
      it('offers only the models newly served since the last check', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-team';
        vi.mocked(discoverProviderModels).mockResolvedValue(
          tokenPlanProvider.models!.map((model) => ({ id: model.id })),
        );

        const { result } = setUpTokenPlanUpdate(
          'qwen3.7-plus',
          servedTemplate.filter((model) => model.id !== 'qwen3.6-plus'),
          { version: tokenVersion, servedModels: servedRecord },
        );

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        expect(result.current.providerUpdateRequest!.entries[0]!.diff).toEqual({
          added: unservedIds,
          removed: [],
          currentModelAffected: false,
        });
      });

      // 【補足】提供モデル再確認での「後で」は、postponedServedModels に集合を保存し、postponedVersion は
      // 空文字（tombstone）にする。版の先送りではなく集合の先送りとして扱う。
      it('later postpones the served models, not the version', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
        await result.current.providerUpdateRequest!.onConfirm('later');

        expect(writes()).toContainEqual({
          key: metadataKey('postponedServedModels'),
          value: servedRecord,
        });
        expect(writes()).toContainEqual({
          key: metadataKey('postponedVersion'),
          value: '',
        });
      });

      // 【補足】同じ提供モデル集合を先送り中（クールダウン内）なら提示しない。
      it('does not prompt for postponed served models during the cooldown', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: servedRecord,
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(discoverProviderModels).toHaveBeenCalled();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(result.current.providerUpdateRequest).toBeUndefined();
      });

      // 【補足】先送りした集合と現在の提供モデル集合が違えば、クールダウン中でも提示する。
      it('prompts when the served models differ from the postponed ones', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedServedModels: [...servedRecord, 'glm-5'].sort(),
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
      });

      // 【補足】更新前の版の先送り記録（postponedVersion）が残っていても、提供モデル再確認の提示は止めない。
      it('ignores a version postponement left from before the update', async () => {
        process.env[TOKEN_PLAN_ENV_KEY] = 'sk-sp-personal';
        vi.mocked(discoverProviderModels).mockResolvedValue(servedSpecs);

        const { result } = setUpTokenPlanUpdate('qwen3.7-plus', tokenTemplate, {
          version: tokenVersion,
          postponedVersion: tokenVersion,
          postponedAt: Date.now() - 1000,
        });

        await waitFor(() => {
          expect(result.current.providerUpdateRequest).toBeDefined();
        });
      });
    });

    // 【補足】API キーが保存されていなければ探索せず、通常の（絞り込みなしの）更新を提示する。
    it('skips discovery when no key is stored', async () => {
      const { result } = setUpTokenPlanUpdate();

      await waitFor(() => {
        expect(result.current.providerUpdateRequest).toBeDefined();
      });
      expect(discoverProviderModels).not.toHaveBeenCalled();
    });
  });
});
