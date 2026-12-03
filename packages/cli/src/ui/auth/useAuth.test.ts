/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  AuthType,
  deepseekProvider,
  openRouterProvider,
  tokenPlanProvider,
  customProvider,
  minimaxProvider,
  generateCustomEnvKey as generateCustomApiKeyEnvKey,
  getDefaultModelIds,
  resolveBaseUrl,
  type ProviderSetupInputs,
} from '@qwen-code/qwen-code-core';
import {
  useAuthCommand,
  normalizeCustomModelIds,
  maskApiKey,
} from './useAuth.js';
import { AuthState } from '../types.js';
import { setNestedPropertySafe } from '../../config/settingsUtils.js';
// 【補足】このファイルの役割: 認証 UI の状態と操作をまとめた React カスタムフック useAuthCommand()
// （useAuth.ts、呼び出し元は ui/AppContainer.tsx）と、付随するユーティリティのテスト。
// - useAuthCommand: 認証ダイアログの開閉・閉じられるか（dismissible）・エラー表示・認証中フラグの遷移、
//   各プロバイダー（DeepSeek / OpenRouter / Token Plan / カスタム API キー）の設定保存と認証リフレッシュ、
//   Qwen サブスクリプション有効化の成否を検証する。
// - generateCustomApiKeyEnvKey / normalizeCustomModelIds / maskApiKey: 純粋関数の入出力を検証する。
// renderHook()（@testing-library/react）はフックをテスト用の仮コンポーネント内で実行する仕組みで、
// 状態を変える操作は act() で包み、React の再描画を反映させてから result.current を確認する。
// 先頭の `@vitest-environment jsdom` はブラウザ相当の DOM 環境でこのファイルを実行する指定（React に必要）。

// 【補足】Qwen サブスクリプションの有効化処理（ネットワーク通信を伴う）をモックにし、成功・失敗を制御する。
const activate = vi.hoisted(() => vi.fn());
vi.mock('./activate-subscription.js', () => ({
  activateSubscription: activate,
}));

// 【補足】Qwen の OAuth 認証状態フックは、このテストでは使わないので空の状態を返す。
vi.mock('../hooks/useQwenAuth.js', () => ({
  useQwenAuth: vi.fn(() => ({
    qwenAuthState: {},
    cancelQwenAuth: vi.fn(),
  })),
}));

// 【補足】設定ファイルのバックアップ・復元・後始末は実ファイルに触れるため何もしない関数に差し替える。
// その他（setNestedPropertySafe など）は本物を使う。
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

// 【補足】モデル選択の保存先スコープは常に 'user'（ユーザー設定）とする。
vi.mock('../../config/modelProvidersScope.js', () => ({
  getPersistScopeForModelSelection: vi.fn(() => 'user'),
}));

// 【補足】LoadedSettings（設定の読み込み結果）の簡易モック。setValue('user', 'a.b', 値) が呼ばれると
// ドット区切りのキーで file.settings に書き込み、merged（統合後の設定）からも読めるようにする。
// これにより「どの設定キーに何が保存されたか」を setValue の呼び出しで検証できる。
const createSettings = () => {
  const file = {
    path: '/tmp/settings.json',
    settings: { modelProviders: {} } as Record<string, unknown>,
    originalSettings: {} as Record<string, unknown>,
  };
  return {
    get merged() {
      return file.settings;
    },
    setValue: vi.fn((_scope: unknown, key: string, value: unknown) => {
      setNestedPropertySafe(file.settings, key, value);
      setNestedPropertySafe(file.originalSettings, key, value);
    }),
    recomputeMerged: vi.fn(),
    forScope: vi.fn(() => file),
  };
};

// 【補足】Config の簡易モック。既定の認証方式は OpenAI 互換。refreshAuth（認証のやり直し）や
// recordSlashCommand（セッション記録への /auth 結果の保存）の呼び出しを検証に使う。
const createConfig = (recordSlashCommand = vi.fn()) => {
  const modelsConfig = {
    syncAfterAuthRefresh: vi.fn(),
  };
  return {
    getAuthType: vi.fn<() => AuthType | undefined>(() => AuthType.USE_OPENAI),
    getUsageStatisticsEnabled: vi.fn(() => false),
    reloadModelProvidersConfig: vi.fn(),
    syncModelSelection: vi.fn(),
    refreshAuth: vi.fn(async () => undefined),
    getModelsConfig: vi.fn(() => modelsConfig),
    getChatRecordingService: vi.fn(() => ({ recordSlashCommand })),
  };
};

describe('useAuthCommand', () => {
  // 【補足】テストごとにモックの呼び出し履歴と環境変数のスタブをリセットする。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】環境変数 QWEN_DEFAULT_AUTH_TYPE に OpenAI Responses API 方式を指定しても、
  // 不正な認証方式としてエラーにならないこと。
  it('accepts OpenAI Responses as QWEN_DEFAULT_AUTH_TYPE', () => {
    vi.stubEnv('QWEN_DEFAULT_AUTH_TYPE', AuthType.USE_OPENAI_RESPONSES);
    const settings = createSettings();
    const config = createConfig();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, vi.fn()),
    );

    expect(result.current.authError).toBeNull();
  });

  // 【補足】ユーザーが /auth で開いたダイアログは閉じられる（dismissible）。closeAuthDialog で閉じると
  // 開閉フラグ・dismissible・エラーがすべて戻ることを確認する。
  it('exposes closeAuthDialog that flips isAuthDialogOpen to false', () => {
    const settings = createSettings();
    const config = createConfig();
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    act(() => {
      result.current.openAuthDialog();
    });
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.state.isAuthDialogDismissible).toBe(true);

    act(() => {
      result.current.closeAuthDialog();
    });
    expect(result.current.isAuthDialogOpen).toBe(false);
    expect(result.current.state.isAuthDialogDismissible).toBe(false);
    expect(result.current.authError).toBe(null);
  });

  // 【補足】以前の認証エラーが残っていても、/auth で明示的にダイアログを開けばエラーはクリアされること。
  // その際、認証方式の変更や認証リフレッシュは行わない（開いただけで設定を変えない）ことも確認する。
  // 3 通りの現在の認証方式（未設定 / OpenAI / Qwen サブスクリプション）で同じ挙動になるかを it.each で検証。
  it.each([undefined, AuthType.USE_OPENAI, AuthType.QWEN_SUBSCRIPTION])(
    'clears an earlier error when explicitly opening /auth with provider %s',
    (authType) => {
      const config = createConfig();
      config.getAuthType.mockReturnValue(authType);
      const { result } = renderHook(() =>
        useAuthCommand(createSettings() as never, config as never, vi.fn()),
      );
      act(() =>
        result.current.onAuthError('Could not load Qwen Subscription models.'),
      );
      expect(result.current.authError).not.toBeNull();

      act(() => result.current.openAuthDialog());
      expect(result.current.authError).toBeNull();
      expect(result.current.isAuthDialogOpen).toBe(true);
      expect(result.current.state.isAuthDialogDismissible).toBe(true);
      expect(config.getAuthType()).toBe(authType);
      expect(config.refreshAuth).not.toHaveBeenCalled();
      expect(config.syncModelSelection).not.toHaveBeenCalled();

      act(() => result.current.onAuthError('New login attempt failed.'));
      expect(result.current.authError).toBe('New login attempt failed.');
    },
  );

  // 【補足】ログアウト後（認証方式が未設定）に /auth を開くと、認証状態が未認証にリセットされ、
  // 保留中の認証方式もクリアされ、onAuthChange コールバックが 1 回呼ばれること。
  it('resets authentication UI after logout before opening the picker', () => {
    const config = createConfig();
    const onAuthChange = vi.fn();
    const { result } = renderHook(() =>
      useAuthCommand(
        createSettings() as never,
        config as never,
        vi.fn(),
        onAuthChange,
      ),
    );
    act(() => result.current.setAuthState(AuthState.Authenticated));
    config.getAuthType.mockReturnValue(undefined);
    act(() => result.current.openAuthDialog());
    expect(result.current.authState).toBe(AuthState.Unauthenticated);
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.state.isAuthDialogDismissible).toBe(true);
    expect(result.current.pendingAuthType).toBeUndefined();
    expect(onAuthChange).toHaveBeenCalledOnce();
  });

  // 【補足】起動時に認証方式が未設定なら、ダイアログは閉じられない（認証必須）状態で開く。
  // 途中で /auth を開いて閉じた後に認証エラーが起きても、再び「閉じられない」必須状態に戻ること。
  it('keeps startup authentication required after a command dialog was closed', () => {
    const config = createConfig();
    config.getAuthType.mockReturnValue(undefined);
    const { result } = renderHook(() =>
      useAuthCommand(createSettings() as never, config as never, vi.fn()),
    );
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.state.isAuthDialogDismissible).toBe(false);
    act(() => result.current.openAuthDialog());
    expect(result.current.state.isAuthDialogDismissible).toBe(true);
    act(() => result.current.closeAuthDialog());
    act(() => result.current.onAuthError('Authentication required'));
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.state.isAuthDialogDismissible).toBe(false);
    expect(config.getAuthType()).toBeUndefined();
  });

  // 【補足】初回認証で画像生成専用モデル（image-01）だけを保存した場合、会話用モデルがないので
  // 認証を完了扱いにせず（refreshAuth しない）、ダイアログを開いたまま案内メッセージを出すこと。
  it('keeps first-time authentication open after saving only a preset image model', async () => {
    const settings = createSettings();
    const config = { ...createConfig(), getAuthType: vi.fn(() => undefined) };
    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );
    await act(async () => {
      await result.current.handleProviderSubmit(minimaxProvider, {
        baseUrl: resolveBaseUrl(minimaxProvider),
        apiKey: 'test-image',
        modelIds: ['image-01'],
      });
    });
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'modelProviders.openai',
      expect.arrayContaining([
        expect.objectContaining({ id: 'image-01', imageOnly: true }),
      ]),
    );
    expect(config.refreshAuth).not.toHaveBeenCalled();
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.isAuthenticating).toBe(false);
    expect(result.current.authError).toBe(
      'Service models saved. Configure a conversation model to start chatting.',
    );
    expect(addItem).not.toHaveBeenCalled();
  });

  // 【補足】DeepSeek の設定送信（handleProviderSubmit）の流れを検証する:
  // 1. API キーを env.DEEPSEEK_API_KEY に、認証方式を openai に、先頭のモデルを model.name に保存する
  // 2. 新しい認証方式で refreshAuth を呼ぶ
  // 3. ダイアログを閉じ、成功メッセージを履歴に表示する
  // 4. /auth で開いたダイアログなので、成功メッセージをセッション記録にも残す（resume 時の復元用）
  it('configures DeepSeek via the unified provider submit', async () => {
    const settings = createSettings();
    const recordSlashCommand = vi.fn();
    const config = createConfig(recordSlashCommand);
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    const inputs: ProviderSetupInputs = {
      baseUrl: resolveBaseUrl(deepseekProvider),
      apiKey: 'sk-deepseek',
      modelIds: ['deepseek-v4-flash', 'deepseek-v4-pro'],
    };

    act(() => {
      result.current.openAuthDialog();
    });

    await act(async () => {
      await result.current.handleProviderSubmit(deepseekProvider, inputs);
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'env.DEEPSEEK_API_KEY',
      'sk-deepseek',
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'security.auth.selectedType',
      'openai',
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'model.name',
      'deepseek-v4-flash',
    );
    expect(config.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
    expect(result.current.isAuthDialogOpen).toBe(false);
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Successfully configured DeepSeek'),
      }),
      expect.any(Number),
    );
    expect(recordSlashCommand).toHaveBeenCalledWith({
      phase: 'result',
      rawCommand: '/auth',
      outputHistoryItems: [
        expect.objectContaining({
          text: expect.stringContaining('Successfully configured DeepSeek'),
        }),
      ],
    });
  });

  // 【補足】ダイアログが（起動時などに）自動で開いた場合は、成功メッセージは表示するが、
  // ユーザーが /auth を実行したわけではないのでセッション記録には残さない。
  it('keeps live feedback but skips the /auth record when the dialog auto-opened', async () => {
    const settings = createSettings();
    const recordSlashCommand = vi.fn();
    const config = createConfig(recordSlashCommand);
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    await act(async () => {
      await result.current.handleProviderSubmit(deepseekProvider, {
        baseUrl: resolveBaseUrl(deepseekProvider),
        apiKey: 'sk-deepseek',
        modelIds: ['deepseek-v4-flash'],
      });
    });

    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Successfully configured DeepSeek'),
      }),
      expect.any(Number),
    );
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  // 【補足】/auth で開いたダイアログを閉じたら「/auth から開いた」という記録用フラグ（ラッチ）もクリアされること。
  // その後の認証エラーで自動的に開き直したダイアログからの成功は、記録しない。
  it('clears the /auth recording latch when a command-opened dialog closes', async () => {
    const settings = createSettings();
    const recordSlashCommand = vi.fn();
    const config = createConfig(recordSlashCommand);
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    act(() => {
      result.current.openAuthDialog();
      result.current.closeAuthDialog();
      result.current.onAuthError('later unauthorized');
    });

    await act(async () => {
      await result.current.handleProviderSubmit(deepseekProvider, {
        baseUrl: resolveBaseUrl(deepseekProvider),
        apiKey: 'sk-deepseek',
        modelIds: ['deepseek-v4-flash'],
      });
    });

    expect(addItem).toHaveBeenCalledTimes(1);
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  // 【補足】OpenRouter の設定: API キーは env.OPENROUTER_API_KEY に保存される。
  it('configures OpenRouter via the unified provider submit', async () => {
    const settings = createSettings();
    const config = createConfig();
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    await act(async () => {
      await result.current.handleProviderSubmit(openRouterProvider, {
        baseUrl: resolveBaseUrl(openRouterProvider),
        apiKey: 'sk-or-v1-key',
        modelIds: ['z-ai/glm-4.5-air:free'],
      });
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'env.OPENROUTER_API_KEY',
      'sk-or-v1-key',
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'security.auth.selectedType',
      'openai',
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'model.name',
      'z-ai/glm-4.5-air:free',
    );
    expect(config.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
  });

  // 【補足】Token Plan（Bailian のトークンプラン）は専用のエンドポイントと環境変数名を使う。
  it('configures Token Plan with the independent Token Plan endpoint', async () => {
    const settings = createSettings();
    const config = createConfig();
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    await act(async () => {
      await result.current.handleProviderSubmit(tokenPlanProvider, {
        baseUrl: resolveBaseUrl(tokenPlanProvider),
        apiKey: 'sk-token-plan',
        modelIds: getDefaultModelIds(tokenPlanProvider),
      });
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'env.BAILIAN_TOKEN_PLAN_API_KEY',
      'sk-token-plan',
    );
    expect(config.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
  });

  // 【補足】カスタム API キーの設定: プロトコルとベース URL から生成した環境変数名に API キーを保存する。
  it('configures Custom API Key via the provider install plan flow', async () => {
    const envKey = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com/v1',
    );
    const settings = createSettings();
    const config = createConfig();
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    await act(async () => {
      await result.current.handleProviderSubmit(customProvider, {
        protocol: AuthType.USE_OPENAI,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-custom',
        modelIds: ['custom-model'],
        advancedConfig: {
          enableThinking: true,
        },
      });
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      `env.${envKey}`,
      'sk-custom',
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'model.name',
      'custom-model',
    );
    expect(config.refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI);
  });

  // 【補足】カスタムプロバイダーで wireApi: 'responses' を指定した場合、実際の認証方式は
  // OpenAI Responses API 方式として保存・リフレッシュされること。
  it('uses the effective Responses auth state after OpenAI setup', async () => {
    const settings = createSettings();
    const config = createConfig();
    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, vi.fn()),
    );
    await act(async () => {
      await result.current.handleProviderSubmit(customProvider, {
        protocol: AuthType.USE_OPENAI,
        wireApi: 'responses',
        baseUrl: 'https://responses.test/v1',
        apiKey: 'test',
        modelIds: ['model'],
      });
    });
    expect(settings.setValue).toHaveBeenCalledWith(
      'user',
      'security.auth.selectedType',
      AuthType.USE_OPENAI_RESPONSES,
    );
    expect(config.refreshAuth).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
    );
    expect(result.current.pendingAuthType).toBeUndefined();
  });

  // 【補足】cancelAuthentication は、認証中フラグ・外部認証の状態・エラーをすべてリセットし、
  // ダイアログは開いたまま（別の方式を選び直せる）にすること。
  it('cancelAuthentication resets dialog + flags + clears authError', async () => {
    const settings = createSettings();
    const config = createConfig();
    const addItem = vi.fn();
    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    // Put the hook into the middle of an in-flight auth + an error to make
    // sure cancel resets *all* the visible state, not just isAuthenticating.
    // フックを「認証処理の途中＋エラーあり」の状態にして、cancel が isAuthenticating だけでなく
    // 画面に見える状態を「すべて」リセットすることを確かめる。
    act(() => {
      result.current.onAuthError('boom');
    });
    expect(result.current.authError).toBe('boom');
    expect(result.current.isAuthDialogOpen).toBe(true);

    act(() => {
      result.current.cancelAuthentication();
    });

    expect(result.current.isAuthenticating).toBe(false);
    expect(result.current.externalAuthState).toBeNull();
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.authError).toBeNull();
  });

  // 【補足】設定の適用（refreshAuth）が失敗した場合、例外をエラー表示に変換し、ダイアログを開き直し、
  // 成功メッセージは出さないこと。テレメトリ記録に必要な pendingAuthType が残っていることも確認する。
  it('surfaces install-plan rejection as an auth error and records telemetry', async () => {
    const settings = createSettings();
    const config = createConfig();
    config.refreshAuth = vi.fn(async () => {
      throw new Error('refreshAuth rejected: bad endpoint');
    });
    const addItem = vi.fn();

    const { result } = renderHook(() =>
      useAuthCommand(settings as never, config as never, addItem),
    );

    await act(async () => {
      await result.current.handleProviderSubmit(deepseekProvider, {
        baseUrl: resolveBaseUrl(deepseekProvider),
        apiKey: 'sk-bad',
        modelIds: ['deepseek-v4-flash'],
      });
    });

    // handleAuthFailure should have set the error, reopened the dialog, and
    // cleared the in-flight flag. The success toast must NOT have fired.
    // handleAuthFailure がエラーを設定し、ダイアログを開き直し、処理中フラグをクリアしているはず。
    // 成功のトースト（通知）は出ていてはならない。
    expect(result.current.authError).toEqual(
      expect.stringContaining('refreshAuth rejected'),
    );
    expect(result.current.isAuthDialogOpen).toBe(true);
    expect(result.current.isAuthenticating).toBe(false);
    expect(addItem).not.toHaveBeenCalled();
    // pendingAuthType was set before applyProviderInstallPlan ran, so
    // handleAuthFailure had it available — the AuthEvent path is no longer
    // silently dropped on failure. (We can't assert the telemetry sink
    // directly here, but the visible side effects above all depend on
    // handleAuthFailure having seen pendingAuthType.)
    // pendingAuthType は applyProviderInstallPlan の実行前に設定されるので、handleAuthFailure はそれを
    // 参照できた。つまり失敗時に AuthEvent（テレメトリ）の経路が黙って捨てられることはもうない。
    // （ここではテレメトリの送信先を直接検証できないが、上の目に見える副作用はすべて
    // handleAuthFailure が pendingAuthType を参照できたことに依存している。）
    expect(result.current.pendingAuthType).toBe(AuthType.USE_OPENAI);
  });
});

// 【補足】カスタム API キーを保存する環境変数名の生成ルール。同じ入力なら常に同じ名前（決定的）、
// プロトコルやベース URL が違えば別の名前、末尾スラッシュの有無は同一視する。
// 名前が揺れると、保存したキーを次回起動時に見つけられなくなるため重要。
describe('generateCustomApiKeyEnvKey', () => {
  it('generates deterministic URL-based env key', () => {
    const key = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://api.openai.com/v1',
    );
    expect(key).toMatch(/^QWEN_CUSTOM_API_KEY_[A-Z0-9_]+$/);
    const key2 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://api.openai.com/v1',
    );
    expect(key).toBe(key2);
  });

  it('produces different keys for different protocols', () => {
    const key1 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com/v1',
    );
    const key2 = generateCustomApiKeyEnvKey(
      AuthType.USE_ANTHROPIC,
      'https://api.example.com/v1',
    );
    expect(key1).not.toBe(key2);
  });

  it('produces different keys for different base URLs', () => {
    const key1 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://api.openai.com/v1',
    );
    const key2 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'http://localhost:11434/v1',
    );
    expect(key1).not.toBe(key2);
  });

  it('produces equal keys for URLs that differ only in trailing slash', () => {
    const key1 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://openrouter.ai/api/v1/',
    );
    const key2 = generateCustomApiKeyEnvKey(
      AuthType.USE_OPENAI,
      'https://openrouter.ai/api/v1',
    );
    expect(key1).toBe(key2);
  });
});

// 【補足】カンマ区切りのモデル ID 入力を、トリム・重複除去（順序維持）・空要素除去して配列にする。
describe('normalizeCustomModelIds', () => {
  it('splits comma-separated model IDs', () => {
    const result = normalizeCustomModelIds('qwen/qwen3-coder,openai/gpt-4.1');
    expect(result).toEqual(['qwen/qwen3-coder', 'openai/gpt-4.1']);
  });

  it('trims whitespace from each model ID', () => {
    const result = normalizeCustomModelIds(
      ' qwen/qwen3-coder , openai/gpt-4.1 ',
    );
    expect(result).toEqual(['qwen/qwen3-coder', 'openai/gpt-4.1']);
  });

  it('deduplicates while preserving order', () => {
    const result = normalizeCustomModelIds(
      'qwen/qwen3-coder,openai/gpt-4.1,qwen/qwen3-coder',
    );
    expect(result).toEqual(['qwen/qwen3-coder', 'openai/gpt-4.1']);
  });

  it('removes empty entries', () => {
    const result = normalizeCustomModelIds('qwen/qwen3-coder,,openai/gpt-4.1');
    expect(result).toEqual(['qwen/qwen3-coder', 'openai/gpt-4.1']);
  });

  it('returns empty array for empty input', () => {
    const result = normalizeCustomModelIds('');
    expect(result).toEqual([]);
  });

  it('returns empty array for whitespace-only input', () => {
    const result = normalizeCustomModelIds('  ,  ,  ');
    expect(result).toEqual([]);
  });

  it('handles single model ID', () => {
    const result = normalizeCustomModelIds('qwen/qwen3-coder');
    expect(result).toEqual(['qwen/qwen3-coder']);
  });
});

// 【補足】API キーを画面表示用に伏せ字にする。長いキーは先頭 3 文字と末尾 4 文字だけ見せ、
// 短いキーは全部隠し、空なら「(not set)」と表示する。
describe('maskApiKey', () => {
  it('masks a standard API key showing first 3 and last 4 chars', () => {
    const result = maskApiKey('sk-or-v1-1234567890abcdef');
    expect(result).toBe('sk-...cdef');
  });

  it('shows placeholder for empty string', () => {
    const result = maskApiKey('');
    expect(result).toBe('(not set)');
  });

  it('masks short keys with asterisks', () => {
    const result = maskApiKey('abc');
    expect(result).toBe('***');
  });

  it('masks 6-char keys with asterisks', () => {
    const result = maskApiKey('abcdef');
    expect(result).toBe('***');
  });

  it('trims whitespace before masking', () => {
    const result = maskApiKey('  sk-or-v1-1234567890abcdef  ');
    expect(result).toBe('sk-...cdef');
  });
});

// 【補足】Qwen サブスクリプションの有効化に成功したら、ダイアログを閉じてプロンプトに戻り、
// メールアドレス・プラン・モデル・よく使うコマンドを含む成功サマリーを履歴に表示すること。
it('returns to the prompt and preserves the success summary after subscription activation', async () => {
  activate.mockResolvedValue({
    email: 'builder@example.com',
    member_type: 'pro',
  });
  const config = { ...createConfig(), getModel: () => 'qwen3.8-max' };
  const addItem = vi.fn();
  const hook = renderHook(() =>
    useAuthCommand(createSettings() as never, config as never, addItem),
  );
  act(() => hook.result.current.openAuthDialog());
  expect(hook.result.current.isAuthDialogOpen).toBe(true);
  await act(async () => {
    await hook.result.current.handleSubscriptionSubmit(
      new AbortController().signal,
    );
  });
  expect(hook.result.current.isAuthDialogOpen).toBe(false);
  expect(addItem).toHaveBeenCalledWith(
    {
      type: 'info',
      text: '✓ Signed in successfully · builder@example.com\n✓ Current plan: Qwen Pro. Qwen Code is ready.\n  Model: qwen3.8-max. Run /upgrade to upgrade your plan, /usage to view usage, /model to switch models, or /effort to change reasoning effort.\n  Common commands: /usage   /upgrade   /model   /effort   /status   /logout',
      presentation: 'subscription-success',
    },
    expect.any(Number),
  );
  hook.unmount();
});

// 【補足】有効化が失敗した場合や、AbortSignal で中断された場合は、例外を呼び出し元に伝え、
// ダイアログは開いたまま、成功メッセージも出さないこと。
it('does not close or publish success if activation fails or is cancelled', async () => {
  const addItem = vi.fn();
  const hook = renderHook(() =>
    useAuthCommand(createSettings() as never, createConfig() as never, addItem),
  );
  act(() => hook.result.current.openAuthDialog());
  activate.mockRejectedValueOnce(new Error('activation failed'));
  await act(async () => {
    await expect(
      hook.result.current.handleSubscriptionSubmit(
        new AbortController().signal,
      ),
    ).rejects.toThrow('activation failed');
  });
  const controller = new AbortController();
  controller.abort();
  activate.mockResolvedValue({
    email: 'builder@example.com',
    member_type: 'pro',
  });
  await act(async () => {
    await expect(
      hook.result.current.handleSubscriptionSubmit(controller.signal),
    ).rejects.toThrow();
  });
  expect(hook.result.current.isAuthDialogOpen).toBe(true);
  expect(addItem).not.toHaveBeenCalled();
  hook.unmount();
});
