/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/core/initializer.ts の initializeApp()（React UI 描画前の
// 起動時初期化）と connectIdeForStartup()（IDE 接続）を検証するユニットテスト。
// initializeApp は 1) i18n 初期化 2) 初回認証 performInitialAuth 3) テーマ検証 validateTheme
// 4) IDE 接続 をまとめて行い、結果（authError / themeError / shouldOpenAuthDialog など）を返す。
// 各サブ処理（auth.js / theme.js / i18n / IdeClient）はモックにして、「結果オブジェクトの組み立て方」と
// 「どの条件でどの処理を呼ぶか」だけを検証する。呼び出し元は packages/cli/src/llm.tsx の起動処理。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { LoadedSettings, type SettingsFile } from '../config/settings.js';
import { connectIdeForStartup, initializeApp } from './initializer.js';

// 【補足】依存モジュールの関数をモック関数（vi.fn）に差し替える。vi.mock() のファクトリでは
// `(...args) => mockXxx(...args)` と包んで呼ぶことで、ファクトリ実行時点で未初期化でも
// 実際の呼び出し時に mockXxx を参照できるようにしている（遅延参照）。
const mockPerformInitialAuth = vi.fn();
const mockValidateTheme = vi.fn();
const mockInitializeI18n = vi.fn();

vi.mock('./auth.js', () => ({
  performInitialAuth: (...args: unknown[]) => mockPerformInitialAuth(...args),
}));

vi.mock('./theme.js', () => ({
  validateTheme: (...args: unknown[]) => mockValidateTheme(...args),
}));

// 【補足】resolveLanguageSetting は実装を簡略化して再現する。
// 優先順位: 環境変数 QWEN_CODE_LANG > 設定値 > 'auto'。
vi.mock('../i18n/index.js', () => ({
  initializeI18n: (...args: unknown[]) => mockInitializeI18n(...args),
  resolveLanguageSetting: (settingsLang?: string) =>
    process.env['QWEN_CODE_LANG'] || settingsLang || 'auto',
}));

// 【補足】IDE 接続まわりのモック。IdeClient.getInstance() が connect() を持つオブジェクトを返すようにし、
// 接続が試みられたか・テレメトリー logIdeConnection が記録されたかを検証する。
const mockConnect = vi.fn();
const mockGetInstance = vi.fn().mockResolvedValue({ connect: mockConnect });
const mockLogIdeConnection = vi.fn();

// 【補足】importOriginal で本物の core モジュールを読み込み、スプレッド `...actual` で全エクスポートを
// 引き継いだうえで、IDE 関連のものだけを上書きする（部分モック）。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    IdeClient: { getInstance: () => mockGetInstance() },
    IdeConnectionEvent: vi.fn().mockImplementation((type) => ({ type })),
    IdeConnectionType: { START: 'start' },
    logIdeConnection: (...args: unknown[]) => mockLogIdeConnection(...args),
  };
});

describe('initializeApp', () => {
  // 【補足】initializeApp が使う Config のメソッドだけを持つ最小モック。
  // 既定では「認証方式 api_key、明示指定なし、IDE モード無効、メモリファイル 0 件」。
  let mockConfig: {
    getModelsConfig: ReturnType<typeof vi.fn>;
    getIdeMode: ReturnType<typeof vi.fn>;
    getMemoryFileCount: ReturnType<typeof vi.fn>;
    getAuthType: ReturnType<typeof vi.fn>;
    getModel: ReturnType<typeof vi.fn>;
  };
  let mockSettings: {
    merged: Record<string, unknown>;
    setValue: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();

    mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api_key'),
        wasAuthTypeExplicitlyProvided: vi.fn().mockReturnValue(false),
      }),
      getIdeMode: vi.fn().mockReturnValue(false),
      getMemoryFileCount: vi.fn().mockReturnValue(0),
      getAuthType: vi.fn(),
      getModel: vi.fn().mockReturnValue('saved-model'),
    };

    mockSettings = {
      merged: { general: { language: 'en' } },
      setValue: vi.fn(),
    };

    mockPerformInitialAuth.mockResolvedValue(null);
    mockValidateTheme.mockReturnValue(null);
    mockInitializeI18n.mockResolvedValue(undefined);
  });

  // 【補足】設定 general.language の値で i18n が初期化されること。
  it('should initialize i18n with language from settings', async () => {
    await initializeApp(mockConfig as never, mockSettings as never);

    expect(mockInitializeI18n).toHaveBeenCalledWith('en');
  });

  // 【補足】環境変数 QWEN_CODE_LANG が設定値より優先されること。vi.stubEnv で一時的に環境変数を差し替え、
  // vi.unstubAllEnvs で元に戻す（他テストへの影響を防ぐ）。
  it('should initialize i18n with QWEN_CODE_LANG env var if set', async () => {
    vi.stubEnv('QWEN_CODE_LANG', 'zh');

    await initializeApp(mockConfig as never, mockSettings as never);
    expect(mockInitializeI18n).toHaveBeenCalledWith('zh');

    vi.unstubAllEnvs();
  });

  // 【補足】認証・テーマとも成功なら authError / themeError が null になること。
  it('should return no errors on successful initialization', async () => {
    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.authError).toBeNull();
    expect(result.themeError).toBeNull();
    expect(result.memoryFileCount).toBe(0);
  });

  // 【補足】認証失敗時は authError にメッセージが入り、認証ダイアログを開くフラグが立つこと。
  // また選択済みの認証方式を設定から消していない（setValue を呼ばない）ことも確認する。
  it('should return authError when auth fails', async () => {
    mockPerformInitialAuth.mockResolvedValue('Auth failed');

    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.authError).toBe('Auth failed');
    expect(result.shouldOpenAuthDialog).toBe(true);
    expect(result.skipStartupAuthDialog).toBeUndefined();
    // initializeApp does not clear the selected auth type on failure
    // initializeApp は失敗時に、選択済みの認証方式をクリアしない。
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  // 【補足】it.each は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // サブスクリプション認証が設定されているが認証が成立していない（getAuthType() が undefined）場合、
  // 1) 未サインイン（null） 2) 保存済みモデルが利用不可 のどちらでも、起動時の認証ダイアログを抑止し
  // （skipStartupAuthDialog=true）、入力欄（composer）を開いたままにすることを検証する。
  // 2) のメッセージはエラーではなくお知らせ（authNotice）として UI に出す。
  it.each([
    null,
    'The selected model, saved-model, is no longer available. Run /model to choose another model.',
  ])(
    'keeps the composer open for a configured subscription (%s)',
    async (error) => {
      mockConfig
        .getModelsConfig()
        .getCurrentAuthType.mockReturnValue('qwen-subscription');
      mockPerformInitialAuth.mockResolvedValue(error);
      const result = await initializeApp(
        mockConfig as never,
        mockSettings as never,
      );
      expect(result.skipStartupAuthDialog).toBe(true);
      expect(result.authNotice).toBe(error ?? undefined);
      expect(result.authError).toBe(error);
    },
  );

  // 【補足】サブスクリプション起動時のフォールバックモデル（performInitialAuth の第 3 引数）の決定を検証する。
  // 実際の判定は packages/cli/src/config/modelProvidersScope.ts の getSubscriptionStartupFallbackModel()。
  // 前提: ユーザー設定は「サブスクリプション認証 + user-model」、ワークスペース設定は「saved-model」
  // （Config.getModel() も 'saved-model'）。ワークスペースがモデル名だけを上書きしている場合に限り、
  // ユーザー設定のモデル 'user-model' に戻せる（expected）。ワークスペースや system が認証方式・
  // エンドポイント（baseUrl）・プロバイダーを指定している場合や、CLI で明示指定された場合（allow=false）、
  // 別の認証方式を強制するポリシーがある場合は、フォールバックしない（expected は undefined）。
  // `it.each<{...}>` は TS のジェネリクスでテストケースの型を指定しており、`$label` がテスト名に展開される。
  it.each<{
    label: string;
    allow?: boolean;
    workspace?: SettingsFile['settings'];
    system?: SettingsFile['settings'];
    expected?: string;
  }>([
    { label: 'model-only override', expected: 'user-model' },
    { label: 'explicit CLI selection', allow: false },
    {
      label: 'empty workspace endpoint',
      workspace: { model: { name: 'saved-model', baseUrl: '' } },
      expected: 'user-model',
    },
    {
      label: 'workspace endpoint',
      workspace: {
        model: { name: 'saved-model', baseUrl: 'https://example.test/v1' },
      },
    },
    {
      label: 'workspace authentication',
      workspace: {
        security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
      },
    },
    { label: 'workspace providers', workspace: { modelProviders: {} } },
    {
      label: 'system authentication',
      system: {
        security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
      },
    },
    {
      label: 'a policy requiring another authentication type',
      system: { security: { auth: { enforcedType: AuthType.USE_OPENAI } } },
    },
  ])(
    'resolves the startup subscription fallback for $label',
    async ({ allow = true, workspace, system, expected }) => {
      mockConfig
        .getModelsConfig()
        .getCurrentAuthType.mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
      // 【補足】1 つの設定スコープ（SettingsFile）を作るヘルパー。デフォルト引数 `= {}` で空設定を表す。
      const layer = (
        settings: SettingsFile['settings'] = {},
      ): SettingsFile => ({
        path: '',
        settings,
        originalSettings: settings,
      });
      // 【補足】LoadedSettings の引数順は (system, systemDefaults, user, workspace, isTrusted, 移行済みスコープ)。
      // モックではなく本物の LoadedSettings を使い、スコープのマージ結果も含めて検証している。
      const settings = new LoadedSettings(
        layer(system),
        layer(),
        layer({
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
          model: { name: 'user-model' },
        }),
        layer({ model: { name: 'saved-model' }, ...workspace }),
        true,
        new Set(),
      );

      await initializeApp(mockConfig as never, settings, {
        allowSubscriptionStartupFallback: allow,
        allowUnlistedSubscriptionModel: true,
      });

      expect(mockPerformInitialAuth).toHaveBeenCalledExactlyOnceWith(
        mockConfig,
        AuthType.QWEN_SUBSCRIPTION,
        expected,
        true,
      );
    },
  );

  // 【補足】テーマ検証の結果がそのまま themeError に入ること。
  it('should return themeError when theme validation fails', async () => {
    mockValidateTheme.mockReturnValue('Theme not found');

    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.themeError).toBe('Theme not found');
  });

  // 【補足】認証方式が CLI 引数・設定で明示されていなければ、成功していても認証ダイアログを開くこと。
  it('should set shouldOpenAuthDialog when auth was not explicitly provided', async () => {
    mockConfig
      .getModelsConfig()
      .wasAuthTypeExplicitlyProvided.mockReturnValue(false);

    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.shouldOpenAuthDialog).toBe(true);
  });

  // 【補足】明示指定されていても、認証エラーがあれば認証ダイアログを開くこと。
  it('should set shouldOpenAuthDialog when auth error occurs', async () => {
    mockConfig
      .getModelsConfig()
      .wasAuthTypeExplicitlyProvided.mockReturnValue(true);
    mockPerformInitialAuth.mockResolvedValue('Auth failed');

    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.shouldOpenAuthDialog).toBe(true);
  });

  // 【補足】明示指定かつ成功なら、認証ダイアログは開かないこと。
  it('should not open auth dialog when auth was explicitly provided and succeeds', async () => {
    mockConfig
      .getModelsConfig()
      .wasAuthTypeExplicitlyProvided.mockReturnValue(true);

    const result = await initializeApp(
      mockConfig as never,
      mockSettings as never,
    );

    expect(result.shouldOpenAuthDialog).toBe(false);
  });

  // 【補足】IDE モードなら、既定では initializeApp 内で IDE 接続とテレメトリー記録まで行うこと。
  it('should connect to IDE by default when in IDE mode', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);

    await initializeApp(mockConfig as never, mockSettings as never);

    expect(mockGetInstance).toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalled();
    expect(mockLogIdeConnection).toHaveBeenCalled();
  });

  // 【補足】deferIdeConnection: true なら initializeApp 内では接続しないこと。
  // 対話型 TUI は最初の描画を速くするため、IDE 接続を描画後に回す。
  it('should not connect to IDE when deferred', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);

    await initializeApp(mockConfig as never, mockSettings as never, {
      deferIdeConnection: true,
    });

    expect(mockGetInstance).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockLogIdeConnection).not.toHaveBeenCalled();
  });

  // 【補足】connectIdeForStartup() を直接呼んだ場合も、IDE モードなら接続すること（遅延接続の経路）。
  it('should connect to IDE through startup helper', async () => {
    mockConfig.getIdeMode.mockReturnValue(true);

    await connectIdeForStartup(mockConfig as never);

    expect(mockGetInstance).toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalled();
    expect(mockLogIdeConnection).toHaveBeenCalled();
  });

  // 【補足】IDE モードでなければ connectIdeForStartup() は何もしないこと。
  it('should not connect to IDE through startup helper when not in IDE mode', async () => {
    mockConfig.getIdeMode.mockReturnValue(false);

    await connectIdeForStartup(mockConfig as never);

    expect(mockGetInstance).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockLogIdeConnection).not.toHaveBeenCalled();
  });

  // 【補足】IDE モードでなければ initializeApp も IDE 接続を試みないこと。
  it('should not connect to IDE when not in IDE mode', async () => {
    mockConfig.getIdeMode.mockReturnValue(false);

    await initializeApp(mockConfig as never, mockSettings as never);

    expect(mockGetInstance).not.toHaveBeenCalled();
  });

  // 【補足】言語設定が無ければ 'auto'（OS のロケールから自動判定）で i18n を初期化すること。
  it('should default language to auto when no setting is provided', async () => {
    mockSettings.merged = {};

    await initializeApp(mockConfig as never, mockSettings as never);

    expect(mockInitializeI18n).toHaveBeenCalledWith('auto');
  });
});
