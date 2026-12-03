/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/model` スラッシュコマンド（modelCommand.ts）の単体テスト。
// `/model` は 1 つのコマンドで複数の「モデル枠」を扱う:
//   - メインモデル: 引数なし → 選択ダイアログ、`<model-id>` → 即時切り替え（Config.switchModel + 設定保存）
//   - `<model-id> <prompt>`: 切り替えずに 1 ターンだけ別モデルで実行（submit_prompt + modelOverride）
//   - --fast / --voice / --vision（+ --timeout）/ --compaction / --image: 補助モデルの設定
//   - --project / --global: 保存先スコープ（workspace / user 設定）の指定
// テストは主に次の観点を検証する:
//   1. 正しい Config メソッド・設定キーに、正しい値（authType 付きセレクタや baseUrl ピン留めを含む）で書き込むこと
//   2. 検証に失敗したら Config も設定ファイルも変更しないこと（中途半端な状態を残さない）
//   3. 非対話モードではダイアログを開かず、現在値をテキストで返すこと（URL 内の認証情報は伏せる）
//   4. 各モデル枠の用途に合わないモデル（fastOnly / voiceOnly / imageOnly など）を拒否すること
// Config・LoadedSettings は各テストで必要なメソッドだけを vi.fn() で用意した部分モックを使う
// （`as unknown as Config` は部分オブジェクトを Config 型として扱うための二段キャスト）。
// 【補足】モデルの「セレクタ」表記: `id`、`authType:id`（例 openai:qwen-vl-max）、`id(authType)`（例 gpt-4(openai)）があり、
// 同じ id が複数エンドポイントにある場合は `authType:id\0baseUrl`（NUL 文字区切り）で特定のエンドポイントに「ピン留め」して保存する。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { modelCommand, isPickerOnlyModelInvocation } from './modelCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SettingScope } from '../../config/settings.js';
import {
  AuthType,
  type ContentGeneratorConfig,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { buildAcpModelOptions } from '../../utils/acpModelUtils.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';

// Helper function to create a mock config
// モック Config を作るヘルパー関数。
// 【補足】getContentGeneratorConfig は現在のモデル・認証方式（authType）を返す。null は「コンテンツ生成器が未初期化」を表す。
function createMockConfig(
  contentGeneratorConfig: ContentGeneratorConfig | null,
): Partial<Config> {
  return {
    getContentGeneratorConfig: vi.fn().mockReturnValue(contentGeneratorConfig),
    getVisionBridgeTimeoutMs: vi.fn().mockReturnValue(undefined),
  };
}

// 【補足】モック LoadedSettings（設定ファイル群）を作るヘルパー。setValue は設定保存の呼び出しを検証するためのスパイ。
// 既定は isTrusted: false（未信頼ワークスペース）なので、保存先は通常 User スコープになる。
function createMockSettings(setValue = vi.fn()): Partial<LoadedSettings> {
  return {
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    isTrusted: false,
    setValue,
  } as unknown as Partial<LoadedSettings>;
}

describe('modelCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
    vi.clearAllMocks();
  });

  // 【補足】コマンド名と、補完候補に表示される説明文（全フラグの使い方を含む）が変わっていないこと。
  it('should have the correct name and description', () => {
    expect(modelCommand.name).toBe('model');
    expect(modelCommand.description).toBe(
      'Switch the model for this session (--fast for suggestion model, --voice for voice transcription model, --vision for the vision bridge model, --compaction for chat compression model, --image for the image generation model, --project to persist to project settings, --global to persist to user settings, [model-id] to switch immediately, or [model-id] [prompt] to run a one-off prompt on another model; the inline prompt is sent verbatim without @file expansion).',
    );
  });

  // 【補足】引数補完（completion）の確認。チャットにも画像生成にも使える「兼用」モデルは
  // メインモデルの候補にも --image の候補にも出ること。--image では画像専用（imageOnly）や
  // vision 専用でも画像生成可能なモデルも候補に含まれる（getAllConfiguredModels: 全認証方式の設定済みモデル）。
  it('should complete dual-role models in main and image modes', async () => {
    mockContext.services.config = {
      getAvailableModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-dual-role',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
      ]),
      getAllConfiguredModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-dual-role',
          authType: AuthType.USE_OPENAI,
          supportsImageGeneration: true,
        },
        {
          id: 'qwen-image-2.0',
          authType: AuthType.USE_ANTHROPIC,
          imageOnly: true,
        },
        {
          id: 'qwen-vision-only',
          authType: AuthType.USE_OPENAI,
          visionOnly: true,
          supportsImageGeneration: true,
        },
      ]),
    } as unknown as Config;

    const mainResult = await modelCommand.completion!(mockContext, 'q');
    const imageResult = await modelCommand.completion!(
      mockContext,
      '--image q',
    );

    expect(mainResult).toEqual(['qwen-dual-role']);
    expect(imageResult).toEqual([
      'qwen-dual-role',
      'qwen-image-2.0',
      'qwen-vision-only',
    ]);
  });

  // 【補足】兼用モデルが --fast / --voice / --vision / --compaction の補完候補から除外されないこと。
  // it.each は同じテストを引数違いで繰り返す機能で、テスト名の %s にフラグ名が入る。
  it.each(['fast', 'voice', 'vision', 'compaction'] as const)(
    'should keep dual-role models eligible for --%s completion',
    async (mode) => {
      mockContext.services.config = {
        getAvailableModels: vi.fn().mockReturnValue([
          {
            id: 'qwen-dual-role',
            authType: AuthType.USE_OPENAI,
            supportsImageGeneration: true,
          },
        ]),
      } as unknown as Config;

      const result = await modelCommand.completion!(
        mockContext,
        `--${mode} qwen`,
      );

      expect(result).toEqual(['qwen-dual-role']);
    },
  );

  // 【補足】--compaction の補完では、特定用途専用のモデル（voiceOnly / imageOnly / visionOnly / fastOnly）を除外し、
  // 汎用のチャットモデルだけを候補にすること（チャット圧縮には通常の文章生成能力が必要なため）。
  it('should complete compaction-eligible models for --compaction flag', async () => {
    mockContext.services.config = {
      getAvailableModels: vi.fn().mockReturnValue([
        {
          id: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        },
        {
          id: 'qw-voice-model',
          authType: AuthType.USE_OPENAI,
          voiceOnly: true,
        },
        {
          id: 'qw-image-model',
          authType: AuthType.USE_OPENAI,
          imageOnly: true,
        },
        {
          id: 'qw-vision-model',
          authType: AuthType.USE_OPENAI,
          visionOnly: true,
        },
        {
          id: 'qw-fast-model',
          authType: AuthType.USE_OPENAI,
          fastOnly: true,
        },
      ]),
    } as unknown as Config;

    const result = await modelCommand.completion!(
      mockContext,
      '--compaction qw',
    );

    expect(result).toEqual(['qwen-max']);
  });

  // 【補足】Config がまだない（起動途中など）ときはエラーメッセージを返すこと。
  it('should return error when config is not available', async () => {
    mockContext.services.config = null;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Configuration not available.',
    });
  });

  // 【補足】コンテンツ生成器が未初期化（認証前など）でも、引数なしならモデル選択ダイアログを開けること。
  // ダイアログからモデルを選ぶことで復旧できるようにするため。
  it('opens the model picker without an initialized content generator', async () => {
    const mockConfig = createMockConfig(null);
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  // 【補足】authType が消えた（認証が解除された）状態でもダイアログを開けること。
  it('opens the model picker after the active authentication was cleared', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: undefined,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  // 【補足】以下 4 件: 認証方式（QWEN_OAUTH / USE_OPENAI / その他 / 未定義）に関わらず、引数なしならダイアログを返すこと。
  it('should return dialog action for QWEN_OAUTH auth type', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: AuthType.QWEN_OAUTH,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should return dialog action for USE_OPENAI auth type', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should return dialog action for unsupported auth types', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: 'UNSUPPORTED_AUTH_TYPE' as AuthType,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  it('should handle undefined auth type', async () => {
    const mockConfig = createMockConfig({
      model: 'test-model',
      authType: undefined,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'model',
    });
  });

  // 【補足】アクティブな認証がない状態でも、`id(authType)` で明示的に認証方式を指定すれば切り替えられること。
  // switchModel に initializeIfNeeded: true（必要なら生成器を初期化する）が渡ることを確認する。
  // テスト名の %j は引数を JSON 形式で埋め込む指定。
  it.each([null, { model: '' }])(
    'switches an explicitly qualified provider without active auth (%j)',
    async (generationConfig) => {
      const switchModel = vi.fn().mockResolvedValue(undefined);
      mockContext.services.config = {
        ...createMockConfig(generationConfig),
        getAvailableModelsForAuthType: vi.fn(() => [
          { id: 'qwen3.6-plus', authType: AuthType.USE_OPENAI },
        ]),
        switchModel,
      } as unknown as Config;
      mockContext.services.settings = createMockSettings() as LoadedSettings;

      expect(
        await modelCommand.action!(mockContext, 'qwen3.6-plus(openai)'),
      ).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
      expect(switchModel).toHaveBeenCalledWith(
        AuthType.USE_OPENAI,
        'qwen3.6-plus',
        { initializeIfNeeded: true },
      );
    },
  );

  // 【補足】OAuth 系（qwen-oauth）を明示指定した場合は、requireCachedCredentials: true も渡すこと。
  // コマンド実行中にブラウザ認証フローを勝手に始めず、保存済みの認証情報があるときだけ切り替えるため。
  it('requires cached credentials for an explicit OAuth selection without active auth', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext.services.config = {
      ...createMockConfig({ model: '' }),
      getAvailableModelsForAuthType: vi.fn(() => [
        { id: 'coder-model', authType: AuthType.QWEN_OAUTH },
      ]),
      switchModel,
    } as unknown as Config;
    mockContext.services.settings = createMockSettings() as LoadedSettings;
    await modelCommand.action!(mockContext, 'coder-model(qwen-oauth)');
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'coder-model',
      {
        initializeIfNeeded: true,
        requireCachedCredentials: true,
      },
    );
  });

  // 【補足】対話モードで `/model qwen-max` → switchModel で切り替え、設定 model.name に保存すること。
  // 対話モード（TUI）では ACP 用のセッションモデル記録（recordSessionModel）は呼ばれない。
  it('should switch a dual-role model directly in interactive mode', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    mockContext = createMockCommandContext({
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'qwen-max',
              label: 'Qwen Max',
              supportsImageGeneration: true,
            },
          ]),
          switchModel,
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel,
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      'qwen-max',
    );
    // `/model <id>` is an id-only switch, so any baseUrl disambiguator left by
    // a previous model-picker selection must be cleared (empty-string tombstone)
    // to avoid resolving to a different provider on next launch.
    // `/model <id>` は id だけを指定する切り替えなので、以前のモデル選択ダイアログで残された
    // baseUrl の識別子（disambiguator）は消さなければならない（空文字列を「墓標（tombstone）」として書く）。
    // そうしないと、次回起動時に別のプロバイダーへ解決されてしまう。
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.baseUrl',
      '',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: qwen-max',
    });
    expect(recordSessionModel).not.toHaveBeenCalled();
  });

  // 【補足】ACP モード（IDE などの外部クライアントから操作されるモード）では、切り替えの「後で」
  // セッションのモデルを記録すること（recordSessionModel）。invocationCallOrder で呼び出し順を比較している。
  // switchModel のモック実装で currentModel を書き換え、切り替え後の値が記録されることも確かめる。
  it('records the session model in ACP mode after switching', async () => {
    const setValue = vi.fn();
    let currentModel = 'old-model';
    const switchModel = vi.fn().mockImplementation(async () => {
      currentModel = 'qwen-max';
    });
    const recordSessionModel = vi.fn().mockResolvedValue(true);
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-max',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
          getModel: vi.fn(() => currentModel),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
          getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel,
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel.mock.invocationCallOrder[0]).toBeLessThan(
      recordSessionModel.mock.invocationCallOrder[0],
    );
    expect(recordSessionModel).toHaveBeenCalledWith({
      modelId: 'qwen-max',
      authType: AuthType.QWEN_OAUTH,
    });
  });

  // 【補足】executionPolicy.persistModelSelection が false のセッション（独立したセッション用のポリシー）では、
  // 切り替えはするが設定ファイルには保存しない（setValue を呼ばない）こと。
  it('switches the standalone session model without persisting defaults', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      executionPolicy: {
        allowSessionReset: false,
        allowWorkspaceSettingsWrite: false,
        persistModelSelection: false,
        blockedBuiltinCommandNames: [],
      },
      invocation: { raw: '/model qwen-max', name: 'model', args: 'qwen-max' },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
          getModel: vi.fn().mockReturnValue('qwen-max'),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getActiveRuntimeModelSnapshot: vi.fn().mockReturnValue(undefined),
          getCurrentModelRegistryBaseUrl: vi.fn().mockReturnValue(undefined),
          getChatRecordingService: vi.fn().mockReturnValue({
            recordSessionModel: vi.fn().mockResolvedValue(true),
          }),
        },
        settings: createMockSettings(setValue),
      },
    });

    await modelCommand.action!(mockContext, 'qwen-max');

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】同じポリシー下では、保存先指定（--project）や補助モデル指定（--fast）はエラーにし、
  // 何も変更しない（switchModel / setFastModel / setValue のどれも呼ばない）こと。
  it('rejects standalone model scope and auxiliary selectors before mutation', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      executionPolicy: {
        allowSessionReset: false,
        allowWorkspaceSettingsWrite: false,
        persistModelSelection: false,
        blockedBuiltinCommandNames: [],
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    await expect(
      modelCommand.action!(mockContext, '--project qwen-max'),
    ).resolves.toMatchObject({ type: 'message', messageType: 'error' });
    await expect(
      modelCommand.action!(mockContext, '--fast qwen-flash'),
    ).resolves.toMatchObject({ type: 'message', messageType: 'error' });
    expect(switchModel).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】`/model qwen-max explain this code` → モデルを切り替えず、そのプロンプトだけを qwen-max で実行する
  // submit_prompt（modelOverride: 'qwen-max'）を返すこと。
  it('runs a trailing prompt on the given model inline without switching or persisting', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model qwen-max explain this code',
        name: 'model',
        args: 'qwen-max explain this code',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'qwen-max explain this code',
    );

    // Inline override is per-turn: no session switch, no persistence.
    // インラインの上書きはそのターン限り: セッションの切り替えも保存もしない。
    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'explain this code',
      modelOverride: 'qwen-max',
    });
  });

  // 【補足】インライン実行でも、存在しないモデル id はエラーにすること。
  it('rejects an inline prompt when the model id is not available', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model missing-model hello',
        name: 'model',
        args: 'missing-model hello',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'missing-model hello',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  // 【補足】インライン実行は現在のプロバイダー（認証方式）内のモデルに限る。別プロバイダー指定はエラーにする
  // （1 ターンだけ別の認証情報・エンドポイントに切り替える仕組みは無いため）。
  it('rejects an inline prompt that targets a different provider', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model gpt-4(openai) hello',
        name: 'model',
        args: 'gpt-4(openai) hello',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'gpt-4(openai) hello',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('different provider'),
    });
  });

  // 【補足】認証方式も id も同じでも、エンドポイント（baseUrl）や API キーの環境変数が違えば別プロバイダー扱いでエラーにすること。
  it('rejects an inline prompt whose model belongs to a same-auth-type provider with a different endpoint/credentials', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model shared-id hello',
        name: 'model',
        args: 'shared-id hello',
      },
      services: {
        config: {
          // Active provider: one OpenAI-compatible endpoint/credential.
          // 現在のプロバイダー: OpenAI 互換のエンドポイント・認証情報の 1 組。
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'shared-id',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            apiKeyEnvKey: 'PROVIDER_A_KEY',
          }),
          switchModel,
          // Same id + auth type, but a different provider's endpoint/credential.
          // id と認証方式は同じだが、別プロバイダーのエンドポイント・認証情報。
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-id',
              label: 'Shared',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://provider-b.example/v1',
              envKey: 'PROVIDER_B_KEY',
            },
          ]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(mockContext, 'shared-id hello');

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('different provider'),
    });
  });

  // 【補足】エンドポイントと認証情報が現在のプロバイダーと一致すれば、インライン実行を許可すること。
  it('runs an inline prompt when the model matches the active provider endpoint/credentials', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model shared-id hello there',
        name: 'model',
        args: 'shared-id hello there',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'other',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://provider-a.example/v1',
            apiKeyEnvKey: 'PROVIDER_A_KEY',
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-id',
              label: 'Shared',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://provider-a.example/v1',
              envKey: 'PROVIDER_A_KEY',
            },
          ]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'shared-id hello there',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'hello there',
      modelOverride: 'shared-id',
    });
  });

  // 【補足】ACP モードにはターン単位でモデルを上書きする仕組みがないため、インライン実行はエラーにすること。
  it('rejects an inline prompt in ACP mode (no per-turn override pipeline)', async () => {
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      executionMode: 'acp',
      invocation: {
        raw: '/model qwen-max explain this',
        name: 'model',
        args: 'qwen-max explain this',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
        },
        settings: createMockSettings(vi.fn()),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'qwen-max explain this',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  // 【補足】存在しないモデルへの直接切り替えは、切り替えも保存もせず、設定方法を含むエラーメッセージを返すこと。
  it('should not persist the model when direct model validation fails', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model missing-model',
        name: 'model',
        args: 'missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'missing-model');

    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'missing-model' is not available for auth type 'qwen-oauth'.\n" +
        "No models are configured for auth type 'qwen-oauth'.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  // 【補足】検証は通ったが switchModel 自体が失敗した場合、例外をそのまま投げ、設定は保存しないこと
  // （保存してしまうと、次回起動時に動かないモデルが選ばれた状態になる）。
  it('should not persist the model when direct model switching fails after validation', async () => {
    const setValue = vi.fn();
    const switchError = new Error('Refresh failed');
    const switchModel = vi.fn().mockRejectedValue(switchError);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model qwen-max',
        name: 'model',
        args: 'qwen-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          switchModel,
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
        },
        settings: createMockSettings(setValue),
      },
    });

    await expect(modelCommand.action!(mockContext, 'qwen-max')).rejects.toThrow(
      'Refresh failed',
    );

    expect(switchModel).toHaveBeenCalledWith(AuthType.QWEN_OAUTH, 'qwen-max', {
      initializeIfNeeded: true,
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】エラーメッセージに、その認証方式で使えるモデル一覧と設定方法（settings.modelProviders、/auth）を含めること。
  it('should explain how to configure models when direct switching fails', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model definitely-not-a-model',
        name: 'model',
        args: 'definitely-not-a-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      'definitely-not-a-model',
    );

    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'definitely-not-a-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': gpt-4.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  // 【補足】その認証方式にモデルが 1 つも設定されていない場合は、「設定されていない」旨を案内すること。
  it('should explain when no models are configured for direct switching', async () => {
    const setValue = vi.fn();
    const switchModel = vi
      .fn()
      .mockRejectedValue(
        new Error("Model 'gpt-4o' not found for authType 'openai'"),
      );
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model gpt-4o',
        name: 'model',
        args: 'gpt-4o',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, 'gpt-4o');

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Model 'gpt-4o' is not available for auth type 'openai'.\n" +
        "No models are configured for auth type 'openai'.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
    });
  });

  // 【補足】`gpt-4(openai)` のように認証方式付きで指定すると、その認証方式で switchModel し、
  // 選択中の認証方式（security.auth.selectedType）とモデル名の両方を保存すること。
  it('should switch provider-qualified models through switchModel', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: `/model gpt-4(${AuthType.USE_OPENAI})`,
        name: 'model',
        args: `gpt-4(${AuthType.USE_OPENAI})`,
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.QWEN_OAUTH,
          }),
          getAuthType: vi.fn().mockReturnValue(AuthType.QWEN_OAUTH),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      `gpt-4(${AuthType.USE_OPENAI})`,
    );

    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, 'gpt-4', {
      initializeIfNeeded: true,
    });
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      'gpt-4',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: gpt-4',
    });
  });

  // 【補足】--fast（プロンプト候補などに使う軽量モデル）は、メインと別の認証方式のモデルでも設定できること
  // （getAllConfiguredModels で全認証方式から探す）。設定 fastModel と Config.setFastModel の両方を更新する。
  it('should set fast models configured under another auth type', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast deepseek-v4-flash',
        name: 'model',
        args: '--fast deepseek-v4-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'deepseek-v4-flash',
              label: 'deepseek-v4-flash',
              authType: AuthType.USE_OPENAI,
            },
            {
              id: 'claude-opus-4-7',
              label: 'claude-opus-4-7',
              authType: AuthType.USE_ANTHROPIC,
            },
          ]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast deepseek-v4-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('deepseek-v4-flash');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: deepseek-v4-flash',
    });
  });

  // 【補足】`openai:deepseek-v4-flash` のような認証方式付きセレクタは、その形のまま保存すること。
  it('should set authType-qualified fast model selectors', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:deepseek-v4-flash',
        name: 'model',
        args: '--fast openai:deepseek-v4-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [
                  {
                    id: 'deepseek-v4-flash',
                    label: 'deepseek-v4-flash',
                    authType: AuthType.USE_OPENAI,
                  },
                ]
              : [],
          ),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:deepseek-v4-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'openai:deepseek-v4-flash',
    );
    expect(setFastModel).toHaveBeenCalledWith('openai:deepseek-v4-flash');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: openai:deepseek-v4-flash',
    });
  });

  it.each([
    ['--project', SettingScope.Workspace],
    ['--global', SettingScope.User],
  ] as const)(
    // 【補足】ACP クライアントが提示したモデル選択肢（同じ id 'shared' で baseUrl が違う 2 行）のルート ID で --fast を指定すると、
    // その行のエンドポイントにピン留めしたセレクタ（`openai:shared\0<baseUrl>`）を指定スコープに保存し、実行中の設定も更新すること。
    // 結果メッセージに baseUrl 内の認証情報（user:secret や token=value）が漏れないことも確認する。
    'pins an ACP fast-model row at %s and updates the live runtime',
    async (flag, scope) => {
      const privateUrl = 'https://user:secret@second.example/v1?token=value';
      const models = [
        {
          id: 'shared',
          label: 'First',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://first.example/v1',
          registryBaseUrl: 'https://first.example/v1',
        },
        {
          id: 'shared',
          label: 'Second',
          authType: AuthType.USE_OPENAI,
          baseUrl: privateUrl,
          registryBaseUrl: privateUrl,
        },
      ];
      const route = buildAcpModelOptions(models)[1]!.modelId;
      const args = `--fast ${route} ${flag}`;
      const setValue = vi.fn();
      const setFastModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: { raw: `/model ${args}`, name: 'model', args },
        services: {
          config: {
            getContentGeneratorConfig: vi
              .fn()
              .mockReturnValue({ authType: AuthType.USE_OPENAI }),
            getAllConfiguredModels: vi.fn().mockReturnValue(models),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue(models),
            setFastModel,
          },
          settings: { ...createMockSettings(setValue), isTrusted: true },
        },
      });
      const result = await modelCommand.action!(mockContext, args);
      const pinned = `openai:shared\0${privateUrl}`;
      expect(setValue).toHaveBeenCalledWith(scope, 'fastModel', pinned);
      expect(setFastModel).toHaveBeenCalledWith(pinned);
      expect(result).toMatchObject({ messageType: 'info' });
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(JSON.stringify(result)).not.toContain('token=value');
    },
  );

  // 【補足】既に存在しない（古い）ACP ルート ID はエラーにし、保存しないこと。
  it('rejects a stale fast ACP route without persisting it', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: { name: 'model', args: '--fast qwen-route:v1:stale' },
      services: {
        config: {
          getContentGeneratorConfig: vi
            .fn()
            .mockReturnValue({ authType: AuthType.USE_OPENAI }),
          getAllConfiguredModels: vi.fn().mockReturnValue([]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });
    const result = await modelCommand.action!(
      mockContext,
      '--fast qwen-route:v1:stale',
    );
    expect(result).toMatchObject({ messageType: 'error' });
    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
  });

  // 【補足】画面に表示されたセレクタ（ピン留めの baseUrl 部分を除いた形）をそのまま入力し直しても、
  // 既存のエンドポイントのピン留めを維持すること。同じ id のモデルが 2 つ（使い切ったプラン / 無料枠）ある状況で、
  // ピンが外れると最初の同 id エントリ（使い切った方）に結び付いてしまう不具合（#12760）の回帰テスト。
  it('keeps the live endpoint pin when --fast re-enters the displayed selector (#12760)', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    const pinned = 'openai:shared-fast\0https://free-quota.example.com/v1';
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:shared-fast',
        name: 'model',
        args: '--fast openai:shared-fast',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-max',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'shared-fast',
              label: 'shared-fast (token plan)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://exhausted-plan.example.com/v1',
            },
            {
              id: 'shared-fast',
              label: 'shared-fast (free quota)',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://free-quota.example.com/v1',
            },
          ]),
          setFastModel,
        },
        settings: {
          ...createMockSettings(setValue),
          merged: { fastModel: pinned } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:shared-fast',
    );

    // The bare re-entry must not overwrite the pin and rebind the first
    // same-id entry.
    // 裸のセレクタで入力し直しても、ピン留めを上書きして最初の同 id エントリに結び付け直してはならない。
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      'openai:shared-fast',
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      pinned,
    );
    expect(setFastModel).toHaveBeenCalledWith(pinned);
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Fast Model: openai:shared-fast',
    });
  });

  // 【補足】どの認証方式にもない --fast モデルはエラーにし、設定済みモデル一覧を案内すること。
  it('should reject unavailable fast models across all auth types', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast missing-model',
        name: 'model',
        args: '--fast missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-turbo',
              label: 'Qwen Turbo',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Fast model 'missing-model' is not configured for any auth type.\n" +
        'Configured models: qwen-turbo.\n' +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.',
    });
  });

  // 【補足】認証方式付きで指定された場合は、その認証方式のモデル一覧で案内すること。
  it('should reject unavailable authType-qualified fast models', async () => {
    const setValue = vi.fn();
    const setFastModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast openai:missing-model',
        name: 'model',
        args: '--fast openai:missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [{ id: 'gpt-4', label: 'GPT-4', authType }]
              : [],
          ),
          setFastModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--fast openai:missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setFastModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Fast model 'missing-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': gpt-4.\n" +
        'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model --fast without a model to choose from configured models.',
    });
  });

  // 【補足】--vision は vision bridge（テキスト専用のメインモデルの代わりに画像を読み取って文字にするモデル）の設定。
  // 認証方式と baseUrl を付けた完全なセレクタ（`openai:qwen-vl-max\0https://...`）で保存すること。
  it('should set the vision bridge model', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://vision.example.com/v1',
            },
          ]),
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen-vl-max\0https://vision.example.com/v1',
    );
    expect(setVisionModel).toHaveBeenCalledWith(
      'openai:qwen-vl-max\0https://vision.example.com/v1',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Vision Model: qwen-vl-max',
    });
  });

  // 【補足】同じ認証方式に同じ id のモデルが複数エンドポイントある場合は、どれか分からないのでエラーにすること。
  it('rejects ambiguous same-provider vision model endpoints', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'token endpoint',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://token.example.com/v1',
            },
            {
              id: 'qwen-vl-max',
              label: 'account endpoint',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://account.example.com/v1',
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('matches multiple configured endpoints'),
    });
  });

  // 【補足】別々の認証方式に同じ id がある場合は、`openai:qwen-vl-max` のような認証方式付きの指定方法を提案すること。
  it('suggests an auth-qualified selector for cross-provider vision ambiguity', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-vl-max',
        name: 'model',
        args: '--vision qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'OpenAI endpoint',
              authType: AuthType.USE_OPENAI,
            },
            {
              id: 'qwen-vl-max',
              label: 'Anthropic endpoint',
              authType: AuthType.USE_ANTHROPIC,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-vl-max',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining('openai:qwen-vl-max'),
    });
  });

  it('should set authType-qualified vision model selectors', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:qwen-vl-max',
        name: 'model',
        args: '--vision openai:qwen-vl-max',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'claude-opus-4-7',
            authType: AuthType.USE_ANTHROPIC,
          }),
          getAvailableModelsForAuthType: vi.fn((authType: AuthType) =>
            authType === AuthType.USE_OPENAI
              ? [
                  {
                    id: 'qwen-vl-max',
                    label: 'qwen-vl-max',
                    authType: AuthType.USE_OPENAI,
                  },
                ]
              : [],
          ),
          // The pinned model lives on a different provider than the primary, so
          // the set-time primary guard (config.isCurrentPrimaryModel) never fires.
          // ピン留めするモデルはメインとは別のプロバイダーにあるので、設定時のメインモデル判定
          // （config.isCurrentPrimaryModel）は発動しない。
          isCurrentPrimaryModel: (m: { id: string }) =>
            m.id === 'claude-opus-4-7',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision openai:qwen-vl-max',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen-vl-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Vision Model: openai:qwen-vl-max',
    });
  });

  it('rejects a malformed --vision selector with no model id', async () => {
    // `openai:` is a known authType with no model id — resolveModelId throws.
    // The --vision handler's try/catch must turn that into an error result
    // instead of letting the exception escape or persisting a half-baked pin.
    // `openai:` は既知の認証方式だがモデル id がない — resolveModelId が例外を投げる。
    // --vision の処理の try/catch は、例外を外に漏らしたり中途半端なピン留めを保存したりせず、エラー結果に変換しなければならない。
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:',
        name: 'model',
        args: '--vision openai:',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision openai:');

    expect(setValue).not.toHaveBeenCalled();
    expect(setVisionModel).not.toHaveBeenCalled();
    const msg = result as { messageType: string };
    expect(msg.messageType).toBe('error');
  });

  // 【補足】画像入力に対応しているか分からないモデルでも設定自体は受け付けるが、確認メッセージで警告すること
  // （モデル情報が不完全なだけで実際は対応している可能性もあるため、拒否まではしない）。
  it('still sets a non-image-capable vision model but warns', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen3.7-max',
        name: 'model',
        args: '--vision qwen3.7-max',
      },
      services: {
        config: {
          // Primary differs from the pinned model so the guard doesn't fire.
          // メインモデルはピン留めするモデルと別なので、メインモデル判定は発動しない。
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          // qwen3.7-max is text-only (no modalities / isVision) → bridge can't use it.
          // qwen3.7-max はテキスト専用（modalities / isVision なし）→ bridge としては使えない。
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3.7-max',
              label: 'qwen3.7-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen3.7-max',
    );

    // The pin is still honored...
    // ピン留め自体は受け付ける…
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'visionModel',
      'openai:qwen3.7-max',
    );
    expect(setVisionModel).toHaveBeenCalledWith('openai:qwen3.7-max');
    // ...but the confirmation warns it isn't image-capable.
    // …が、確認メッセージで画像対応でないことを警告する。
    const msg = result as { messageType: string; content: string };
    expect(msg.messageType).toBe('info');
    expect(msg.content).toContain('Vision Model: qwen3.7-max');
    expect(msg.content).toMatch(/not a known image-capable model/i);
  });

  // 【補足】現在のメインモデルを vision bridge に指定するのはエラーにすること。
  it('rejects pinning the current primary model as the vision bridge', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision qwen-plus',
        name: 'model',
        args: '--vision qwen-plus',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-plus',
              label: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          // qwen-plus IS the current primary, so it can't double as the vision
          // bridge — the runtime guard would silently ignore the pin.
          // qwen-plus は現在のメインモデルそのものなので、vision bridge を兼ねることはできない
          // — 実行時のガードがそのピン留めを黙って無視してしまう（だから設定時点で拒否する）。
          isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision qwen-plus',
    );

    const msg = result as { messageType: string; content: string };
    expect(msg.messageType).toBe('error');
    expect(msg.content).toMatch(/current primary model/i);
    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】どの認証方式にもない --vision モデルはエラーにし、設定方法を案内すること。
  it('should reject unavailable vision models across all auth types', async () => {
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision missing-model',
        name: 'model',
        args: '--vision missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision missing-model',
    );

    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Vision model 'missing-model' is not configured for any auth type.\n" +
        'Configured models: qwen-vl-max.\n' +
        'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.',
    });
  });

  it('should reject an authType-qualified vision model missing from that provider', async () => {
    // Exercises the `selector.authType` branch: a qualified id absent from that
    // provider's list reports the per-authType message, not the all-providers one.
    // `selector.authType` の分岐を通す: 認証方式付きの id がそのプロバイダーの一覧にない場合、
    // 全プロバイダー向けではなく、その認証方式向けのメッセージを報告する。
    const setValue = vi.fn();
    const setVisionModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --vision openai:ghost-model',
        name: 'model',
        args: '--vision openai:ghost-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue([
            {
              id: 'qwen-vl-max',
              label: 'qwen-vl-max',
              authType: AuthType.USE_OPENAI,
            },
          ]),
          setVisionModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--vision openai:ghost-model',
    );

    expect(setVisionModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Vision model 'ghost-model' is not available for auth type 'openai'.\n" +
        "Available models for 'openai': qwen-vl-max.\n" +
        'Configure an image-capable model in settings.modelProviders and ensure the required environment variables are set. Run /model --vision <model-id> to set it, or leave it unset to auto-pick a same-provider vision model.',
    });
  });

  // 【補足】対話モードで `--vision` だけなら vision モデル選択ダイアログを開くこと。
  it('should open the vision model dialog for /model --vision in interactive mode', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'vision-model',
    });
  });

  // 【補足】非対話モードでは、現在の vision モデル（NUL 区切りの baseUrl は括弧書きで表示）と
  // vision bridge のタイムアウト（既定 30 秒）、変更方法をテキストで返すこと。
  it('should return current vision model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel: 'qwen-vl-max\0https://vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: qwen-vl-max (https://vision.example.com/v1)\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  // 【補足】baseUrl に含まれるユーザー情報（user:sk-secret@ のような認証情報）は表示時に伏せること（秘密情報の漏洩防止）。
  it('should redact userinfo from the vision model baseUrl in non-interactive readback', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel:
              'qwen-vl-max\0https://user:sk-secret@vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: qwen-vl-max (https://vision.example.com/v1)\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  // 【補足】--image の現在値表示でも同様に、baseUrl の認証情報を伏せること。
  it('should redact userinfo from the image model baseUrl in non-interactive readback', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--image' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            imageModel:
              'openai:dall-e\0https://user:sk-secret@image.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current image model: openai:dall-e (https://image.example.com/v1)\nUse "/model --image <model-id>" to set the image generation model.',
    });
  });

  // 【補足】設定値が壊れている（id が空で NUL + baseUrl だけ）場合、それを隠さずに NUL を `\0` と見える形で表示すること。
  it('should show a malformed vision model setting without hiding the empty selector', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--vision' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            visionModel: '\0https://vision.example.com/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--vision');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current vision model: \\0https://vision.example.com/v1\nUse "/model --vision <model-id>" to set the vision bridge model.' +
        '\nVision bridge timeout: 30s (default)\nUse "/model --vision --timeout <seconds>" to change it.',
    });
  });

  // 【補足】--vision と --timeout の組み合わせ（vision bridge が画像を読み取る処理のタイムアウト設定）を検証する。
  describe('--vision --timeout', () => {
    // 【補足】タイムアウト系テスト用のコンテキストを作るヘルパー。
    // - runtimeTimeoutMs: 実行中の Config が持つタイムアウト（setVisionBridgeTimeoutMs で更新される状態付きモック）
    // - setTopLevelValues: 複数の設定キーを 1 回でまとめて保存するメソッドのスパイ
    // - higherPriorityTimeoutMs: より優先度の高い設定（例: workspace 設定）が別の値を持っている状況を表す。
    //   指定すると、保存後の統合済み設定（merged）がその値のままになり、保存しても実効値が変わらない状況を再現する。
    function timeoutContext(
      overrides: {
        executionMode?: CommandContext['executionMode'];
        models?: Array<Record<string, unknown>>;
        higherPriorityTimeoutMs?: number;
      } = {},
    ) {
      const setValue = vi.fn();
      const setTopLevelValues = vi.fn<LoadedSettings['setTopLevelValues']>();
      const setVisionModel = vi.fn();
      let runtimeTimeoutMs: number | undefined =
        overrides.higherPriorityTimeoutMs ?? 45_000;
      const setVisionBridgeTimeoutMs = vi.fn(
        (timeoutMs: number | undefined) => {
          runtimeTimeoutMs = timeoutMs;
        },
      );
      const context = createMockCommandContext({
        executionMode: overrides.executionMode ?? 'interactive',
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue(
              overrides.models ?? [
                {
                  id: 'qwen-vl-max',
                  label: 'qwen-vl-max',
                  authType: AuthType.USE_OPENAI,
                  modalities: { image: true },
                },
              ],
            ),
            isCurrentPrimaryModel: (m: { id: string }) => m.id === 'qwen-plus',
            setVisionModel,
            setVisionBridgeTimeoutMs,
            getVisionBridgeTimeoutMs: vi.fn(() => runtimeTimeoutMs),
            getAvailableModels: vi
              .fn()
              .mockReturnValue([{ id: 'qwen-vl-max' }, { id: 'qwen-plus' }]),
          },
          settings: { ...createMockSettings(setValue), setTopLevelValues },
        },
      });
      setTopLevelValues.mockImplementation((_scope, values) => {
        context.services.settings.merged.visionBridgeTimeoutMs =
          overrides.higherPriorityTimeoutMs ?? values.visionBridgeTimeoutMs;
      });
      return {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      };
    }

    it.each([
      ['--vision --timeout 60', 60_000, '60s'],
      ['--vision --timeout 60s', 60_000, '60s'],
      ['--vision --timeout 90000ms', 90_000, '90s'],
      ['--vision --timeout 1500ms', 1_500, '1500ms'],
      ['--timeout 120 --vision', 120_000, '120s'],
    ])(
      // 【補足】秒（60 / 60s）・ミリ秒（90000ms）の各表記と、フラグの順序違いを受け付け、
      // モデルは変えずにタイムアウトだけを User スコープに保存・反映すること（ダイアログは開かない）。
      '%j sets only the timeout without opening the picker',
      async (args, timeoutMs, shown) => {
        const {
          context,
          setTopLevelValues,
          setVisionModel,
          setVisionBridgeTimeoutMs,
        } = timeoutContext();

        const result = await modelCommand.action!(context, args);

        expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
          SettingScope.User,
          { visionBridgeTimeoutMs: timeoutMs },
        );
        expect(setVisionBridgeTimeoutMs).toHaveBeenCalledWith(timeoutMs);
        expect(setVisionModel).not.toHaveBeenCalled();
        expect(result).toEqual({
          type: 'message',
          messageType: 'info',
          content: `Vision bridge timeout: ${shown}`,
        });
      },
    );

    // 【補足】--global を付けると User スコープに保存し、メッセージに (global) と付くこと。
    it('persists the timeout to the requested scope', async () => {
      const { context, setTopLevelValues } = timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--global --vision --timeout 90',
      );

      expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
        SettingScope.User,
        { visionBridgeTimeoutMs: 90_000 },
      );
      expect(result).toMatchObject({
        content: 'Vision bridge timeout: 90s (global)',
      });
    });

    // 【補足】モデルとタイムアウトを同時に指定すると、setValue を個別に呼ばず setTopLevelValues で 1 回にまとめて保存すること
    // （片方だけ保存されて片方が失敗する、という中途半端な状態を避けるため）。
    it('sets the vision model and the timeout together', async () => {
      const {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      } = timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--vision qwen-vl-max --timeout 45',
      );

      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
        SettingScope.User,
        {
          visionModel: 'openai:qwen-vl-max',
          visionBridgeTimeoutMs: 45_000,
        },
      );
      expect(setVisionModel).toHaveBeenCalledWith('openai:qwen-vl-max');
      expect(setVisionBridgeTimeoutMs).toHaveBeenCalledWith(45_000);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Vision Model: qwen-vl-max\nVision bridge timeout: 45s',
      });
    });

    it.each([
      ['--vision --timeout 60 --global', { visionBridgeTimeoutMs: 60_000 }, ''],
      [
        '--vision qwen-vl-max --timeout 60 --global',
        { visionBridgeTimeoutMs: 60_000, visionModel: 'openai:qwen-vl-max' },
        'Vision Model: qwen-vl-max\n',
      ],
    ])(
      // 【補足】より優先度の高い設定が 30 秒を持っている場合、保存はするが実効値は 30 秒のままなので、
      // 実行中の Config にも 30 秒を反映し、その旨をメッセージで説明すること。
      'keeps the effective higher-priority timeout for %j',
      async (args, writes, prefix) => {
        const { context, setTopLevelValues, setVisionBridgeTimeoutMs } =
          timeoutContext({ higherPriorityTimeoutMs: 30_000 });

        const result = await modelCommand.action!(context, args);

        expect(setTopLevelValues).toHaveBeenCalledExactlyOnceWith(
          SettingScope.User,
          writes,
        );
        expect(setVisionBridgeTimeoutMs).toHaveBeenCalledExactlyOnceWith(
          30_000,
        );
        expect(result).toMatchObject({
          content:
            prefix +
            'Saved vision bridge timeout 60s (global). A higher-priority setting keeps the effective timeout at 30s.',
        });
      },
    );

    it.each(['--vision --timeout 45', '--vision qwen-vl-max --timeout 45'])(
      // 【補足】設定の保存に失敗したら例外を投げ、実行中のモデルもタイムアウトも変更しないこと（保存 → 反映の順）。
      'leaves the active model and timeout alone when saving %j fails',
      async (args) => {
        const {
          context,
          setValue,
          setTopLevelValues,
          setVisionModel,
          setVisionBridgeTimeoutMs,
        } = timeoutContext();
        setTopLevelValues.mockImplementation(() => {
          throw new Error('settings write failed');
        });

        await expect(modelCommand.action!(context, args)).rejects.toThrow(
          'settings write failed',
        );

        expect(setValue).not.toHaveBeenCalled();
        expect(setVisionModel).not.toHaveBeenCalled();
        expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
      },
    );

    // 【補足】同時に指定した vision モデルが拒否された場合、タイムアウトも保存しないこと。
    it('does not write the timeout when the vision model is rejected', async () => {
      const { context, setValue, setTopLevelValues, setVisionBridgeTimeoutMs } =
        timeoutContext();

      const result = await modelCommand.action!(
        context,
        '--vision missing-model --timeout 45',
      );

      expect(result).toMatchObject({ type: 'message', messageType: 'error' });
      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).not.toHaveBeenCalled();
      expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
    });

    // 【補足】値なし・数字以外・0・小数・分単位（60m）・上限超過（2147484 秒 = setTimeout の上限 2^31-1 ミリ秒を超える）・負数は、
    // 何も書き込まずにエラーにすること。
    it.each([
      ['--vision --timeout', ''],
      ['--vision --timeout --global', ''],
      ['--vision --timeout abc', 'abc'],
      ['--vision --timeout 0', '0'],
      ['--vision --timeout 1.5', '1.5'],
      ['--vision --timeout 60m', '60m'],
      ['--vision --timeout 2147484', '2147484'],
      ['--vision qwen-vl-max --timeout -5', '-5'],
    ])('rejects %j without writing anything', async (args, value) => {
      const {
        context,
        setValue,
        setTopLevelValues,
        setVisionModel,
        setVisionBridgeTimeoutMs,
      } = timeoutContext();

      const result = await modelCommand.action!(context, args);

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: `Invalid --timeout value "${value}". Use a positive whole number of seconds, such as 60, 60s or 90000ms.`,
      });
      expect(setValue).not.toHaveBeenCalled();
      expect(setTopLevelValues).not.toHaveBeenCalled();
      expect(setVisionModel).not.toHaveBeenCalled();
      expect(setVisionBridgeTimeoutMs).not.toHaveBeenCalled();
    });

    it.each(['--timeout 60', '--fast --timeout 60', '--global --timeout 60'])(
      // 【補足】--timeout は --vision 専用。他のフラグと組み合わせたらエラーにすること。
      'rejects %j without --vision',
      async (args) => {
        const { context, setValue, setTopLevelValues } = timeoutContext();

        const result = await modelCommand.action!(context, args);

        expect(result).toEqual({
          type: 'message',
          messageType: 'error',
          content: '--timeout can only be used with --vision.',
        });
        expect(setValue).not.toHaveBeenCalled();
        expect(setTopLevelValues).not.toHaveBeenCalled();
      },
    );

    // 【補足】インラインプロンプトの本文中の `--timeout 60` はフラグとして解釈せず、プロンプトの一部として送ること。
    it('keeps a literal --timeout inside an inline prompt', async () => {
      mockContext = createMockCommandContext({
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.QWEN_OAUTH,
            }),
            getAvailableModelsForAuthType: vi
              .fn()
              .mockReturnValue([{ id: 'qwen-max', label: 'Qwen Max' }]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        'qwen-max what does --timeout 60 do',
      );

      expect(result).toEqual({
        type: 'submit_prompt',
        content: 'what does --timeout 60 do',
        modelOverride: 'qwen-max',
      });
    });

    // 【補足】非対話モードの `--vision` 表示に、現在の実効タイムアウト（45 秒）が含まれること。
    it('reports the current timeout outside interactive mode', async () => {
      const { context } = timeoutContext({ executionMode: 'non_interactive' });

      const result = await modelCommand.action!(context, '--vision');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current vision model: not set\nUse "/model --vision <model-id>" to set the vision bridge model.\nVision bridge timeout: 45s\nUse "/model --vision --timeout <seconds>" to change it.',
      });
    });

    // 【補足】`--timeout 60` の後ろでもモデル id の補完が効くこと。
    it('completes model ids after a --timeout value', async () => {
      const { context } = timeoutContext();

      const result = await modelCommand.completion!(
        context,
        '--vision --timeout 60 qwen-vl',
      );

      expect(result).toEqual(['qwen-vl-max']);
    });
  });

  // 【補足】`--image` だけなら画像生成モデル選択ダイアログを開くこと。
  it('should open the image model dialog for /model --image', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'image-model',
    });
  });

  // 【補足】非対話モードでは現在の画像生成モデルとエンドポイントをテキストで返すこと。
  it('should return the current image model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--image' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: {
            imageModel:
              'openai:qwen-image-2.0\0https://images.example.com/api/v1',
          } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--image');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current image model: openai:qwen-image-2.0 (https://images.example.com/api/v1)\nUse "/model --image <model-id>" to set the image generation model.',
    });
  });

  it.each([
    ['dual-role', { supportsImageGeneration: true }],
    ['legacy image-only', { imageOnly: true }],
    [
      'vision-only dual-role',
      { visionOnly: true, supportsImageGeneration: true },
    ],
    ['legacy image-and-vision-only', { imageOnly: true, visionOnly: true }],
  ] as const)(
    // 【補足】兼用・画像専用（旧形式）・vision 専用兼画像生成など各種フラグのモデルを --image に設定でき、
    // ピン留めセレクタで保存したうえで Config.setImageModel を呼ぶこと（画像生成ツールを再起動なしで登録する "hot-register"）。
    'should set a %s image model and hot-register its tool',
    async (_kind, modelFlags) => {
      const setValue = vi.fn();
      const setImageModel = vi.fn().mockResolvedValue(undefined);
      const baseUrl = 'https://images.example.com/api/v1';
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --image qwen-image-2.0',
          name: 'model',
          args: '--image qwen-image-2.0',
        },
        services: {
          config: {
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'qwen-image-2.0',
                label: 'Qwen Image 2.0',
                authType: AuthType.USE_OPENAI,
                baseUrl,
                registryBaseUrl: baseUrl,
                envKey: 'IMAGE_API_KEY',
                ...modelFlags,
              },
            ]),
            resolveImageGenerationModel: vi.fn().mockReturnValue({
              model: 'qwen-image-2.0',
              baseUrl,
              apiKeyEnv: 'IMAGE_API_KEY',
            }),
            setImageModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--image qwen-image-2.0',
      );

      const persisted = `openai:qwen-image-2.0\0${baseUrl}`;
      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'imageModel',
        persisted,
      );
      expect(setImageModel).toHaveBeenCalledWith(persisted);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Image Model: qwen-image-2.0',
      });
    },
  );

  // 【補足】画像生成モデルは HTTPS の baseUrl と認証情報の環境変数が必須。resolveImageGenerationModel が
  // 解決できない（undefined を返す）ならエラーにし、保存も反映もしないこと。
  it('should reject an image model without valid endpoint credentials', async () => {
    const setValue = vi.fn();
    const setImageModel = vi.fn();
    const resolveImageGenerationModel = vi.fn().mockReturnValue(undefined);
    const baseUrl = 'https://images.example.com/api/v1';
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'dual-role-model',
              authType: AuthType.USE_OPENAI,
              baseUrl,
              supportsImageGeneration: true,
            },
          ]),
          resolveImageGenerationModel,
          setImageModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--image dual-role-model',
    );

    expect(resolveImageGenerationModel).toHaveBeenCalledWith(
      `openai:dual-role-model\0${baseUrl}`,
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Image model 'dual-role-model' must declare a valid HTTPS baseUrl and credential environment variable.",
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(setImageModel).not.toHaveBeenCalled();
  });

  // 【補足】画像生成に対応しない通常のチャットモデルは --image に設定できないこと。
  it('should reject a chat model from /model --image', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen-plus',
              label: 'Qwen Plus',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--image qwen-plus');

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Image model 'qwen-plus' is not configured",
      ),
    });
  });

  // 【補足】対話モードで `--voice` だけなら音声文字起こしモデルの選択ダイアログを開くこと。
  it('should open the voice model dialog for /model --voice in interactive mode', async () => {
    const mockConfig = createMockConfig({
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI,
    });
    mockContext.services.config = mockConfig as Config;

    const result = await modelCommand.action!(mockContext, '--voice');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'voice-model',
    });
  });

  // 【補足】非対話モードでは現在の音声モデルと変更方法をテキストで返すこと。
  it('should return current voice model outside interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      invocation: { args: '--voice' },
      services: {
        config: createMockConfig({
          model: 'qwen-max',
          authType: AuthType.USE_OPENAI,
        }),
        settings: {
          merged: { voiceModel: 'qwen3-asr-flash' } as Record<string, unknown>,
        },
      },
    });

    const result = await modelCommand.action!(mockContext, '--voice');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Current voice model: qwen3-asr-flash\nUse "/model --voice <model-id>" to set voice model.',
    });
  });

  // 【補足】--voice の設定は voiceModel だけを保存し、メインモデル（model.name）や fastModel には触れないこと。
  it('should set voice model without switching the main model', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-asr-flash',
        name: 'model',
        args: '--voice qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://dashscope.example/v1',
            },
          ]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-asr-flash',
    );

    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'voiceModel',
      'qwen3-asr-flash',
    );
    expect(switchModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      expect.any(String),
    );
    expect(setValue).not.toHaveBeenCalledWith(
      expect.any(String),
      'fastModel',
      expect.any(String),
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Voice Model: qwen3-asr-flash',
    });
  });

  // 【補足】設定にない音声モデルはエラーにし、設定済みモデル一覧を案内すること。
  it('should reject unavailable voice models', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice missing-model',
        name: 'model',
        args: '--voice missing-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice missing-model',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'missing-model' is not configured.\n" +
        'Configured models: qwen3-asr-flash.\n' +
        'Configure a unique model id in settings.modelProviders or run /model --voice to select an available model.',
    });
  });

  // 【補足】文字起こしエンドポイント（OpenAI 互換の baseUrl）を使えないモデル（baseUrl なし）はエラーにすること。
  it('should reject voice models that cannot use the transcription endpoint', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-coder',
        name: 'model',
        args: '--voice qwen3-coder',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-coder',
              label: 'qwen3-coder',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-coder',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'qwen3-coder' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.",
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】OpenAI 互換でない認証方式（Anthropic など）のモデルも文字起こしには使えないのでエラーにすること。
  it('should reject non OpenAI-compatible voice models', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice claude-sonnet',
        name: 'model',
        args: '--voice claude-sonnet',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'claude-sonnet',
              label: 'claude-sonnet',
              authType: AuthType.USE_ANTHROPIC,
              baseUrl: 'https://anthropic.example/v1',
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice claude-sonnet',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'claude-sonnet' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.",
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  // 【補足】同じ id の音声モデルが複数あると、どれを使うか決められないので曖昧としてエラーにすること。
  it('should reject duplicate voice model ids as ambiguous', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice qwen3-asr-flash',
        name: 'model',
        args: '--voice qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'first',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://one.example/v1',
            },
            {
              id: 'qwen3-asr-flash',
              label: 'second',
              authType: AuthType.USE_OPENAI,
              baseUrl: 'https://two.example/v1',
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice qwen3-asr-flash',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Voice model 'qwen3-asr-flash' is ambiguous. Configure a unique model id before using /model --voice.",
    });
  });

  // 【補足】--voice では `openai:xxx` を認証方式付きセレクタとして解釈せず、コロンを含むそのままの id として扱うこと
  // （そのため 'openai:qwen3-asr-flash' という id は見つからずエラーになる）。
  it('should treat colon-containing voice model values as literal ids', async () => {
    const setValue = vi.fn();
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --voice openai:qwen3-asr-flash',
        name: 'model',
        args: '--voice openai:qwen3-asr-flash',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue([
            {
              id: 'qwen3-asr-flash',
              label: 'qwen3-asr-flash',
              authType: AuthType.USE_OPENAI,
            },
          ]),
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(
      mockContext,
      '--voice openai:qwen3-asr-flash',
    );

    expect(setValue).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Voice model 'openai:qwen3-asr-flash' is not configured.",
      ),
    });
  });

  // 【補足】`--fast-model` は `--fast` フラグではなくモデル id として扱うこと（フラグは完全一致で判定する）。
  it('should not treat model IDs prefixed with --fast as the --fast flag', async () => {
    const setValue = vi.fn();
    const switchModel = vi.fn().mockResolvedValue(undefined);
    mockContext = createMockCommandContext({
      invocation: {
        raw: '/model --fast-model',
        name: 'model',
        args: '--fast-model',
      },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'qwen-plus',
            authType: AuthType.USE_OPENAI,
          }),
          getAvailableModelsForAuthType: vi
            .fn()
            .mockReturnValue([{ id: '--fast-model', label: '--fast-model' }]),
          switchModel,
        },
        settings: createMockSettings(setValue),
      },
    });

    const result = await modelCommand.action!(mockContext, '--fast-model');

    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      '--fast-model',
      { initializeIfNeeded: true },
    );
    expect(setValue).toHaveBeenCalledWith(
      expect.any(String),
      'model.name',
      '--fast-model',
    );
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: --fast-model',
    });
  });

  // 【補足】--compaction（チャット履歴の圧縮・要約に使うモデル）の設定・表示・解除を検証する。
  describe('--compaction handler', () => {
    // 【補足】設定 compactionModel と Config.setCompactionModel の両方を更新すること。
    it('should set compaction model', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction compaction-model',
          name: 'model',
          args: '--compaction compaction-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'compaction-model',
                label: 'Compaction Model',
                authType: AuthType.USE_OPENAI,
              },
              {
                id: 'gpt-4',
                label: 'GPT-4',
                authType: AuthType.USE_OPENAI,
              },
            ]),
            setCompactionModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction compaction-model',
      );

      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        'compaction-model',
      );
      expect(setCompactionModel).toHaveBeenCalledWith('compaction-model');
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Compaction Model: compaction-model',
      });
    });

    // 【補足】--fast と同じく、表示されたセレクタを入力し直してもエンドポイントのピン留めを維持すること（#12760 の回帰テスト）。
    it('keeps the live endpoint pin when --compaction re-enters the displayed selector (#12760)', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      const pinned = 'openai:shared-compact\0https://free-quota.example.com/v1';
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction openai:shared-compact',
          name: 'model',
          args: '--compaction openai:shared-compact',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              {
                id: 'shared-compact',
                label: 'shared-compact (token plan)',
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://exhausted-plan.example.com/v1',
              },
              {
                id: 'shared-compact',
                label: 'shared-compact (free quota)',
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://free-quota.example.com/v1',
              },
            ]),
            setCompactionModel,
          },
          settings: {
            ...createMockSettings(setValue),
            merged: { compactionModel: pinned } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction openai:shared-compact',
      );

      expect(setValue).not.toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        'openai:shared-compact',
      );
      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        pinned,
      );
      expect(setCompactionModel).toHaveBeenCalledWith(pinned);
      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Compaction Model: openai:shared-compact',
      });
    });

    // 【補足】設定にないモデルは拒否し、setCompactionModel を呼ばないこと。
    it('should reject unavailable compaction models', async () => {
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction missing-model',
          name: 'model',
          args: '--compaction missing-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi
              .fn()
              .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
            setCompactionModel,
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction missing-model',
      );

      expect(setCompactionModel).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('missing-model'),
      });
    });

    // 【補足】非対話モードでは現在の圧縮モデルと設定・解除方法をテキストで返すこと。
    it('should show compaction model info in non-interactive mode', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: {
              compactionModel: 'compaction-model',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current compaction model: compaction-model\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
      });
    });

    // 【補足】ピン留めされた値を表示するときは NUL 以降（baseUrl の識別子）を取り除き、NUL 文字を出力しないこと。
    it('strips the endpoint disambiguator from a pinned compaction model (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: {
              compactionModel:
                'openai:shared-compact\0https://free-quota.example.com/v1',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringMatching(
          /^Current compaction model: openai:shared-compact\n/,
        ),
      });
      expect((result as { content: string }).content).not.toContain('\0');
    });

    // 【補足】手で編集した settings.json で compactionModel が文字列以外（数値 5）でも、例外にせず「未設定」と表示すること。
    it('reports a non-string compactionModel setting as not set instead of throwing (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: createMockConfig({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          settings: {
            merged: { compactionModel: 5 } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining(
          'Current compaction model: not set (falls back to the main model)',
        ),
      });
    });

    // 【補足】未設定ならメインモデルにフォールバックする旨を表示すること。
    it('should show fallback info when compaction model is not set', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--compaction' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            getFastModel: vi.fn().mockReturnValue('fast-model'),
            getModel: vi.fn().mockReturnValue('gpt-4'),
          } as unknown as Partial<Config>,
          settings: {
            merged: {} as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--compaction');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Current compaction model: not set (falls back to the main model)\nUse "/model --compaction <model-id>" to set compaction model, or "/model --compaction clear" to clear the override.',
      });
    });

    // 【補足】`--compaction clear` で設定値を undefined にして上書きを解除し、Config 側も undefined に戻すこと。
    it('should clear compaction model override with --compaction clear', async () => {
      const setValue = vi.fn();
      const setCompactionModel = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --compaction clear',
          name: 'model',
          args: '--compaction clear',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'gpt-4',
              authType: AuthType.USE_OPENAI,
            }),
            setCompactionModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--compaction clear',
      );

      expect(setValue).toHaveBeenCalledWith(
        expect.any(String),
        'compactionModel',
        undefined,
      );
      expect(setCompactionModel).toHaveBeenCalledWith(undefined);
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
    });
  });

  // 【補足】非対話モード（`qwen -p` などのヘッドレス実行）での振る舞い。ダイアログは開けないのでテキストで答える。
  describe('non-interactive mode', () => {
    // 【補足】非対話モードでも、存在しないモデルへの切り替えエラーには対話モードでの対処法（/auth など）を案内すること。
    it('should use interactive-only wording for unavailable direct switches', async () => {
      const setValue = vi.fn();
      const switchModel = vi.fn();
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: {
          raw: '/model missing-model',
          name: 'model',
          args: 'missing-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-plus',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi
              .fn()
              .mockReturnValue([{ id: 'gpt-4', label: 'GPT-4' }]),
            switchModel,
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(mockContext, 'missing-model');

      expect(switchModel).not.toHaveBeenCalled();
      expect(setValue).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content:
          "Model 'missing-model' is not available for auth type 'openai'.\n" +
          "Available models for 'openai': gpt-4.\n" +
          'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /auth to configure or switch providers, or run /model without arguments to choose from configured models.',
      });
    });

    // 【補足】引数なしならダイアログではなく、現在のモデル名をメッセージで返すこと。
    it('should return current model without triggering dialog when no args', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen-max'),
      });
      expect((result as { type: string }).type).toBe('message');
    });

    // 【補足】`--fast` だけなら現在の fast モデルをメッセージで返すこと。
    it('should return current fast model without triggering dialog for --fast no args', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            merged: { fastModel: 'qwen-turbo' } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen-turbo'),
      });
    });

    // 【補足】ピン留めされた fast モデルの表示から NUL 以降を取り除くこと。
    it('strips the endpoint disambiguator from a pinned fast model (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            merged: {
              // What the picker persists for a same-id endpoint pin.
              // 同じ id のエンドポイントをピン留めしたときに、選択ダイアログが保存する形。
              fastModel:
                'openai:shared-fast\0https://free-quota.example.com/v1',
            } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringMatching(
          /^Current fast model: openai:shared-fast\n/,
        ),
      });
      expect((result as { content: string }).content).not.toContain('\0');
    });

    // 【補足】fastModel が文字列以外（オブジェクト）でも例外にせず「未設定」と表示すること。
    it('reports a non-string fastModel setting as not set instead of throwing (#12760)', async () => {
      mockContext = createMockCommandContext({
        executionMode: 'non_interactive',
        invocation: { args: '--fast' },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'qwen-max',
              authType: AuthType.QWEN_OAUTH,
            }),
            getModel: vi.fn().mockReturnValue('qwen-max'),
          },
          settings: {
            // A hand-edited settings.json shape the workspace-models routes
            // already test for.
            // 手で編集された settings.json の形。workspace-models のルートでもすでにテストしている形。
            merged: { fastModel: { id: 'model' } } as Record<string, unknown>,
          },
        },
      });

      const result = await modelCommand.action!(mockContext, '--fast');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('Current fast model: not set'),
      });
    });
  });

  // 【補足】特定の枠専用のモデル（fastOnly / voiceOnly / imageOnly）は、その枠以外では選べないことを検証する。
  // 例: 音声文字起こし専用モデルをメインのチャットモデルにすると会話できないため。
  describe('selector-only model filtering', () => {
    it('should reject fastOnly models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model fast-model',
          name: 'model',
          args: 'fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'fast-model');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model voice-model',
          name: 'model',
          args: 'voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'voice-model');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });

    it('should reject image-generation-only models from normal /model selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model qwen-image-2.0',
          name: 'model',
          args: 'qwen-image-2.0',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAvailableModelsForAuthType: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              {
                id: 'qwen-image-2.0',
                label: 'Image',
                imageOnly: true,
              },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(mockContext, 'qwen-image-2.0');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('qwen-image-2.0'),
      });
    });

    it('should allow fastOnly models in --fast selection', async () => {
      const setValue = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --fast fast-model',
          name: 'model',
          args: '--fast fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
            setFastModel: vi.fn(),
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--fast fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from --fast selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --fast voice-model',
          name: 'model',
          args: '--fast voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
            setFastModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--fast voice-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });

    it('should not filter out voiceOnly models from --voice selection', async () => {
      const setValue = vi.fn();
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --voice qwen3-asr-flash',
          name: 'model',
          args: '--voice qwen3-asr-flash',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              {
                id: 'main-model',
                label: 'Main',
                authType: AuthType.USE_OPENAI,
              },
              {
                id: 'qwen3-asr-flash',
                label: 'ASR',
                voiceOnly: true,
                authType: AuthType.USE_OPENAI,
                baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              },
            ]),
          },
          settings: createMockSettings(setValue),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--voice qwen3-asr-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwen3-asr-flash'),
      });
    });

    it('should reject fastOnly models from --voice selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --voice fast-model',
          name: 'model',
          args: '--voice fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--voice fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject fastOnly models from --vision selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --vision fast-model',
          name: 'model',
          args: '--vision fast-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'fast-model', label: 'Fast', fastOnly: true },
            ]),
            setVisionModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--vision fast-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('fast-model'),
      });
    });

    it('should reject voiceOnly models from --vision selection', async () => {
      mockContext = createMockCommandContext({
        invocation: {
          raw: '/model --vision voice-model',
          name: 'model',
          args: '--vision voice-model',
        },
        services: {
          config: {
            getContentGeneratorConfig: vi.fn().mockReturnValue({
              model: 'main-model',
              authType: AuthType.USE_OPENAI,
            }),
            getAllConfiguredModels: vi.fn().mockReturnValue([
              { id: 'main-model', label: 'Main' },
              { id: 'voice-model', label: 'Voice', voiceOnly: true },
            ]),
            setVisionModel: vi.fn(),
          },
          settings: createMockSettings(),
        },
      });

      const result = await modelCommand.action!(
        mockContext,
        '--vision voice-model',
      );
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('voice-model'),
      });
    });
  });

  // 【補足】--project / --global（保存先スコープ）の解釈を検証する。
  // ダイアログを開く場合は persistScope（'workspace' / 'user'）を戻り値に含め、ダイアログ側の保存先に引き継ぐ。
  describe('scope flags', () => {
    // 【補足】モデル一覧が空の Config を持つコンテキストを用意するヘルパー（必要なテストで一覧を上書きする）。
    function setupContext() {
      const mockConfig = createMockConfig({
        model: 'test-model',
        authType: AuthType.USE_OPENAI,
      });
      (
        mockConfig as Partial<Config> & { [key: string]: unknown }
      ).getAvailableModelsForAuthType = vi.fn().mockReturnValue([]);
      (
        mockConfig as Partial<Config> & { [key: string]: unknown }
      ).getAllConfiguredModels = vi.fn().mockReturnValue([]);
      mockContext.services.config = mockConfig as Config;
      return mockContext;
    }

    it('should include persistScope in dialog return for /model --project', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope in dialog return for /model --global', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
        persistScope: 'user',
      });
    });

    it('should include persistScope for /model --project --fast dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project --fast');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'fast-model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope for /model --global --voice dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global --voice');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'voice-model',
        persistScope: 'user',
      });
    });

    it('should include persistScope for /model --project --vision dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--project --vision');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'vision-model',
        persistScope: 'workspace',
      });
    });

    it('should include persistScope for /model --global --image dialog', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--global --image');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'image-model',
        persistScope: 'user',
      });
    });

    // 【補足】スコープフラグはモデル枠フラグの前後どちらに置いても解釈されること。
    it('should parse scope flags in any position', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '--fast --project');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'fast-model',
        persistScope: 'workspace',
      });
    });

    // 【補足】--project で設定すると Workspace スコープに保存し、確認メッセージに「(this project)」と付くこと。
    it('should show scope suffix in fast model confirmation', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: true,
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAllConfiguredModels = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen3-coder-flash', voiceOnly: false, fastOnly: true },
        ]);
      cfg.setFastModel = vi.fn();
      const result = await modelCommand.action!(
        ctx,
        '--project --fast qwen3-coder-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(this project)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'fastModel',
        'qwen3-coder-flash',
      );
    });

    // 【補足】--global なら User スコープに保存し、「(global)」と付くこと。
    it('should persist to global scope with --global', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAllConfiguredModels = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen3-coder-flash', voiceOnly: false, fastOnly: true },
        ]);
      cfg.setFastModel = vi.fn();
      const result = await modelCommand.action!(
        ctx,
        '--global --fast qwen3-coder-flash',
      );
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(global)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'fastModel',
        'qwen3-coder-flash',
      );
    });

    // 【補足】未信頼ワークスペースでは --project（プロジェクト設定への書き込み）をエラーにすること。
    // 未信頼のリポジトリの設定ファイルは読み込まれないため、書いても効かず、かつ安全上も書かせない。
    it('should reject --project when workspace is untrusted', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: false,
      } as unknown as LoadedSettings;
      const ctx = setupContext();
      ctx.services.settings = settings;
      const result = await modelCommand.action!(ctx, '--project qwen-max');
      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('untrusted'),
      });
      expect(setValue).not.toHaveBeenCalled();
    });

    // 【補足】メインモデルの切り替えでも、--project ならスコープ表示付きで Workspace に保存すること。
    it('should show scope suffix in main model confirmation', async () => {
      const setValue = vi.fn();
      const settings = {
        ...createMockSettings(setValue),
        _merged: {},
        computeMergedSettings: vi.fn(),
        isTrusted: true,
      } as unknown as LoadedSettings;
      const mockGenerator = {
        authType: AuthType.USE_OPENAI,
        model: 'qwen-max',
      };
      const ctx = setupContext();
      ctx.services.settings = settings;
      const cfg = ctx.services.config as unknown as Partial<Config> & {
        [key: string]: unknown;
      };
      cfg.getAvailableModelsForAuthType = vi
        .fn()
        .mockReturnValue([
          { id: 'qwen-max', voiceOnly: false, fastOnly: false },
        ]);
      cfg.switchModel = vi.fn().mockResolvedValue(mockGenerator);
      const result = await modelCommand.action!(ctx, '--project qwen-max');
      expect(result).toMatchObject({
        type: 'message',
        content: expect.stringContaining('(this project)'),
      });
      expect(setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'model.name',
        'qwen-max',
      );
    });

    // 【補足】スコープフラグがなければ persistScope を含めないこと（保存先は既定のロジックで決まる）。
    it('should not include persistScope when no scope flag is given', async () => {
      const ctx = setupContext();
      const result = await modelCommand.action!(ctx, '');
      expect(result).toEqual({
        type: 'dialog',
        dialog: 'model',
      });
    });
  });
});

// 【補足】isPickerOnlyModelInvocation: 引数が「ダイアログを開くだけ」の形（空、またはモデル枠・スコープのフラグのみ）かを判定する関数。
// packages/cli/src/ui/hooks/slashCommandProcessor.ts がこれを使い、ダイアログを開くだけのコマンド行を履歴に残さない。
describe('isPickerOnlyModelInvocation', () => {
  // 【補足】空白のみ・既知のフラグのみ（複数・余分な空白を含む）はダイアログ専用と判定すること。
  it.each([
    '',
    '   ',
    '--fast',
    '--voice',
    '--vision',
    '--compaction',
    '--image',
    '--project',
    '--global',
    '--fast --project',
    '--vision --global',
    '  --fast   --voice  ',
  ])('treats %j as picker-only', (args) => {
    expect(isPickerOnlyModelInvocation(args)).toBe(true);
  });

  // 【補足】モデル id やプロンプトを含むもの、未知のフラグ（--invalid-flag、--fastx）はダイアログ専用ではないと判定すること。
  it.each([
    '--fast qwen3-coder-flash',
    '--vision qwen-vl-max',
    '--project qwen-max',
    '--fast --global qwen-max',
    '--invalid-flag',
    '--fastx',
    'qwen-max',
    'qwen-max write a one-off prompt',
  ])('treats %j as not picker-only', (args) => {
    expect(isPickerOnlyModelInvocation(args)).toBe(false);
  });
});

// 【補足】以下 3 件はサブスクリプション認証（QWEN_SUBSCRIPTION）特有のケース。
// 起動時に生成器の初期化前に失敗していても（例: 以前のモデルがカタログから削除された）、引数なしならモデル選択ダイアログを開けること。
it('opens subscription model selection after startup failed before generator initialization', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockResolvedValue({ models: ['replacement'], cached: false }),
        getModel: vi.fn().mockReturnValue('removed'),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  const result = await modelCommand.action!(context, '');
  expect(result).toMatchObject({ type: 'dialog', dialog: 'model' });
});

// 【補足】サブスクリプションのセッションが切れて（session_changed）モデル一覧の更新が失敗しても、
// ダイアログは開き、他のプロバイダーを選べるようにすること。
it('opens the model picker after subscription expiry so other providers remain selectable', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockRejectedValue(new SubscriptionOAuthError('session_changed')),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  expect(await modelCommand.action!(context, '')).toMatchObject({
    type: 'dialog',
    dialog: 'model',
  });
});

// 【補足】サブスクリプションのモデルを明示的に指定し、カタログへのアクセス権がない（403）場合は、
// サーバーが返したメッセージをそのままエラーとして表示すること。
it('reports catalog permission failures when explicitly selecting a subscription model', async () => {
  const context = createMockCommandContext({
    services: {
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue(null),
        refreshSubscriptionModels: vi
          .fn()
          .mockRejectedValue(
            new SubscriptionOAuthError(
              'request_failed',
              403,
              'Your account cannot access this model catalog.',
            ),
          ),
      },
      settings: {
        ...createMockSettings(),
        merged: {
          security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
        },
      },
    },
  });
  expect(
    await modelCommand.action!(context, 'replacement(qwen-subscription)'),
  ).toMatchObject({
    type: 'message',
    messageType: 'error',
    content: 'Your account cannot access this model catalog.',
  });
});
