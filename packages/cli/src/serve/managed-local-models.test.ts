// 【補足】このファイルの役割: loadManagedLocalModels（managed-local-models.ts）の単体テスト。
// この関数は `qwen serve` のマネージドローカルモードで Web UI に出すモデル一覧と既定モデルを、
// ユーザー設定（settings.json の modelProviders 等）から作る。
// loadSettings を vi.mock でモック化し、テストごとに任意の設定内容（merged）を返させている。
// 主な観点: 会話に使えないモデルや ID が重複するモデルを除外すること、既定モデルの決め方が CLI 本体と一致すること。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { loadSettings } from '../config/settings.js';
import { loadManagedLocalModels } from './managed-local-models.js';

// 【補足】settings.js 全体をモックにし、loadSettings だけを vi.fn() に置き換える（実ファイルを読まないため）。
vi.mock('../config/settings.js', () => ({ loadSettings: vi.fn() }));

// 【補足】vi.stubEnv / vi.stubGlobal で差し替えた環境変数・グローバルをテストごとに元へ戻す。
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('local Managed model catalog', () => {
  // 【補足】既定では空の設定（merged: {}）を返す。各テストで必要に応じて上書きする。
  beforeEach(() => {
    vi.mocked(loadSettings).mockReturnValue({ merged: {} } as ReturnType<
      typeof loadSettings
    >);
  });

  // 【補足】検証内容: 設定から次のモデルが除外され、selected と other だけが残ること。
  // - 'shared' と 'cross-wire': 同じ ID が複数あり、どの接続先を指すか曖昧になるため除外
  // - fastOnly / imageOnly / visionOnly / voiceOnly 等: 補助用途専用で会話に使えないため除外
  //   （realtimeOnly は ModelsConfig 側の列挙で除かれる【推測】）
  // 選択中のモデル（model.name = 'selected'）が先頭に来て defaultModelId になり、label は name か ID になる。
  // また、loadSettings がワークスペース設定や .env を読まない（非信頼扱い）オプションで呼ばれることも確認する。
  // 秘密情報（apiKey, baseUrl）は返り値に含まれない点にも注意。
  it('uses deployment settings and returns only unique conversation model IDs and labels', () => {
    const merged = {
      model: { name: 'selected' },
      security: { auth: { selectedType: 'openai' } },
      providerProtocol: { custom: 'openai' },
      modelProviders: {
        custom: [
          { id: 'other', apiKey: 'secret-key', baseUrl: 'https://private/v1' },
          { id: 'selected', name: 'Selected model' },
          { id: 'shared', baseUrl: 'https://one/v1' },
          { id: 'shared', baseUrl: 'https://two/v1' },
          { id: 'cross-wire' },
          { id: 'fast', fastOnly: true },
          { id: 'image', imageOnly: true },
          { id: 'vision', visionOnly: true },
          { id: 'voice', voiceOnly: true },
          { id: 'realtime', realtimeOnly: true },
        ],
        anthropic: [{ id: 'cross-wire' }],
      },
    };
    vi.mocked(loadSettings).mockReturnValue({ merged } as unknown as ReturnType<
      typeof loadSettings
    >);
    expect(loadManagedLocalModels()).toEqual({
      defaultModelId: 'selected',
      models: [
        { modelId: 'selected', label: 'Selected model' },
        { modelId: 'other', label: 'other' },
      ],
    });
    expect(loadSettings).toHaveBeenCalledWith(process.cwd(), {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: true,
      workspaceTrusted: false,
    });
    // 【補足】返した各モデル ID が、ハーネス（実際にモデルを呼ぶ側）の ModelsConfig でも一意に 1 件に解決できることを確認する。
    // UI で選んだ ID が別の接続先に化けないことの保証。
    const harnessModels = new ModelsConfig({
      modelProvidersConfig: merged.modelProviders,
      providerProtocolConfig: merged.providerProtocol,
    }).getAllConfiguredModels();
    for (const model of loadManagedLocalModels().models) {
      expect(
        harnessModels.filter((entry) => entry.id === model.modelId),
      ).toHaveLength(1);
    }
  });

  // 【補足】検証内容: プロバイダーのモデルが 1 つも設定されていなければ、空の一覧と defaultModelId: undefined を返す。
  it('keeps the existing default fallback when no provider models are configured', () => {
    expect(loadManagedLocalModels()).toEqual({
      models: [],
      defaultModelId: undefined,
    });
  });

  // 【補足】検証内容: 選択中の既定モデルが一覧に無い場合、勝手に別のモデル（other）を既定にせず undefined のままにする。
  // 認証方式（qwen-oauth / openai）が違っても同じ挙動。黙って別プロバイダーを選ぶと意図しない課金先になる恐れがある。
  it.each(['qwen-oauth', 'openai'])(
    'keeps an unmatched %s default instead of silently selecting another provider',
    (authType) => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {
          security: { auth: { selectedType: authType } },
          model: { name: 'default-not-in-catalog' },
          modelProviders: { openai: [{ id: 'other' }] },
        },
      } as unknown as ReturnType<typeof loadSettings>);
      expect(loadManagedLocalModels()).toEqual({
        models: [{ modelId: 'other', label: 'other' }],
        defaultModelId: undefined,
      });
    },
  );

  // 【補足】検証内容: 環境変数 OPENAI_MODEL で選択されたモデルも、CLI と同じ解決ロジック（resolveCliGenerationConfig）で
  // 認識され、先頭に並び替えられて defaultModelId になる。
  it('recognizes an environment-selected configured model using the CLI resolver', () => {
    vi.stubEnv('OPENAI_MODEL', 'model-b');
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        security: { auth: { selectedType: 'openai' } },
        modelProviders: { openai: [{ id: 'model-a' }, { id: 'model-b' }] },
      },
    } as unknown as ReturnType<typeof loadSettings>);
    expect(loadManagedLocalModels()).toEqual({
      models: [
        { modelId: 'model-b', label: 'model-b' },
        { modelId: 'model-a', label: 'model-a' },
      ],
      defaultModelId: 'model-b',
    });
  });
});
