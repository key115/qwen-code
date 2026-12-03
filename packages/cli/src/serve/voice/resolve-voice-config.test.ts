/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resolve-voice-config.ts の loadDaemonVoiceContext()
// （デーモン側でワークスペースの音声文字起こし設定を読み込む関数）の単体テスト。
// - 設定読込（loadSettings）、認証タイプ解決（getAuthTypeFromEnv / resolveCliGenerationConfig）、
//   文字起こし設定解決（resolveVoiceTranscriptionConfig）をすべてモックし、
//   loadDaemonVoiceContext がそれらに「どの引数を渡すか」を検証する。
// - 検証の観点: 解決済み authType の採用、注入された env の伝搬、
//   providerProtocol 付きカスタムプロバイダーの解決、未信頼ワークスペースでの設定スキップ。
// - 本体の呼び出し元は packages/cli/src/serve/voice/voice-ws.ts。
import { AuthType, type ModelsConfig } from '@qwen-code/qwen-code-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される（vi.mock はファイル先頭へ
// 巻き上げられるため）。モック関数をここで作っておかないとファクトリから参照できない。
const mocks = vi.hoisted(() => ({
  loadSettings: vi.fn(),
  getAuthTypeFromEnv: vi.fn(),
  resolveCliGenerationConfig: vi.fn(),
  resolveVoiceTranscriptionConfig: vi.fn(),
  isStreamingVoiceModel: vi.fn(),
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: mocks.loadSettings,
}));

vi.mock('../../utils/modelConfigUtils.js', () => ({
  getAuthTypeFromEnv: mocks.getAuthTypeFromEnv,
  resolveCliGenerationConfig: mocks.resolveCliGenerationConfig,
}));

vi.mock('../../services/voice-transcriber.js', () => ({
  resolveVoiceTranscriptionConfig: mocks.resolveVoiceTranscriptionConfig,
  isStreamingVoiceModel: mocks.isStreamingVoiceModel,
}));

// 【補足】テスト中に process.env を書き換えるため、元の値を保存して afterEach で戻す。
const originalDashscopeApiKey = process.env['DASHSCOPE_API_KEY'];

describe('loadDaemonVoiceContext', () => {
  // 【補足】各テスト後に環境変数を復元し、vi.resetModules() でモジュールキャッシュを破棄する。
  // 各テストは await import() で対象モジュールを読み直すので、前テストの状態が残らない。
  afterEach(() => {
    if (originalDashscopeApiKey === undefined) {
      delete process.env['DASHSCOPE_API_KEY'];
    } else {
      process.env['DASHSCOPE_API_KEY'] = originalDashscopeApiKey;
    }
    vi.resetModules();
    vi.resetAllMocks();
  });

  // 【補足】環境変数からは USE_OPENAI が得られても、resolveCliGenerationConfig が
  // USE_OPENAI_RESPONSES に解決した場合は、ModelsConfig の初期 authType に解決後の値を使うことを検証する。
  it('uses the resolved API auth type instead of the raw OpenAI selection', async () => {
    mocks.loadSettings.mockReturnValue({
      merged: { voiceModel: 'qwen3-asr-flash', modelProviders: {} },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      authType: AuthType.USE_OPENAI_RESPONSES,
      generationConfig: {},
      sources: {},
    });
    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    const context = loadDaemonVoiceContext('/work/voice', {
      env: {},
      workspaceTrusted: true,
    });
    expect((context.models as ModelsConfig).getCurrentAuthType()).toBe(
      AuthType.USE_OPENAI_RESPONSES,
    );
  });

  // 【補足】呼び出し側が渡した env（ランタイムの環境変数スナップショット）が process.env より
  // 優先され、認証タイプ判定・生成設定解決・文字起こし設定解決のすべてに同じオブジェクトが
  // 渡ることを検証する。env 注入時は .env の読み込みをスキップする（skipLoadEnvironment: true）。
  it('uses the injected runtime env for voice auth and model config resolution', async () => {
    const injectedEnv = {
      DASHSCOPE_API_KEY: 'runtime-key',
      OPENAI_API_KEY: 'runtime-openai-key',
    };
    process.env['DASHSCOPE_API_KEY'] = 'process-key';
    mocks.loadSettings.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {},
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    const context = loadDaemonVoiceContext('/work/voice', {
      env: injectedEnv,
      workspaceTrusted: true,
    });

    expect(context.voiceModel).toBe('qwen3-asr-flash');
    expect(context.env).toBe(injectedEnv);
    expect(mocks.getAuthTypeFromEnv).toHaveBeenCalledWith(injectedEnv);
    expect(mocks.resolveCliGenerationConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedAuthType: AuthType.USE_OPENAI,
        env: injectedEnv,
      }),
    );
    expect(mocks.resolveVoiceTranscriptionConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        env: injectedEnv,
        settings: expect.objectContaining({
          merged: expect.objectContaining({ voiceModel: 'qwen3-asr-flash' }),
        }),
        voiceModel: 'qwen3-asr-flash',
      }),
    );
    expect(mocks.loadSettings).toHaveBeenCalledWith('/work/voice', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: false,
      workspaceTrusted: true,
    });
  });

  it('resolves providerProtocol-mapped custom provider groups for voice', async () => {
    // Managed deployments can place a gateway under a custom provider-group
    // id; the daemon's ModelsConfig must thread providerProtocol through so
    // the voice resolver sees the same configured models the CLI would.
    //
    // 日本語
    // マネージド環境ではゲートウェイを独自のプロバイダーグループ ID の下に置くことがある。
    // デーモンの ModelsConfig は providerProtocol を引き継ぐ必要があり、そうすることで
    // 音声リゾルバーが CLI と同じ設定済みモデル群を参照できる。
    // 【補足】'internal-asr' は既知のプロバイダー名ではないため、providerProtocol で
    // 'openai' 互換と指定しない限りモデル一覧に現れない。その経路が働くことを確認している。
    mocks.loadSettings.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {
          'internal-asr': [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              envKey: 'DASHSCOPE_API_KEY',
            },
          ],
        },
        providerProtocol: { 'internal-asr': 'openai' },
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    loadDaemonVoiceContext('/work/voice', { env: {}, workspaceTrusted: true });

    const modelsArg = mocks.resolveVoiceTranscriptionConfig.mock.calls[0][0]
      .config as { getAllConfiguredModels(): Array<{ id: string }> };
    expect(
      modelsArg.getAllConfiguredModels().map((model) => model.id),
    ).toContain('qwen3-asr-flash');
  });

  // 【補足】未信頼（workspaceTrusted: false）のワークスペースではワークスペース設定を
  // 読まない（skipWorkspaceSettings: true）ことを検証する。信頼されていないフォルダの
  // 設定ファイルで音声プロバイダーの接続先などを差し替えられないようにするため。
  it('skips workspace settings when the runtime is untrusted', async () => {
    mocks.loadSettings.mockReturnValue({
      merged: {
        voiceModel: 'qwen3-asr-flash',
        modelProviders: {},
      },
    });
    mocks.getAuthTypeFromEnv.mockReturnValue(AuthType.USE_OPENAI);
    mocks.resolveCliGenerationConfig.mockReturnValue({
      generationConfig: {},
      sources: {},
    });
    mocks.isStreamingVoiceModel.mockReturnValue(false);

    const { loadDaemonVoiceContext } = await import(
      './resolve-voice-config.js'
    );
    loadDaemonVoiceContext('/work/voice', {
      env: {},
      workspaceTrusted: false,
    });

    expect(mocks.loadSettings).toHaveBeenCalledWith('/work/voice', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    });
  });
});
