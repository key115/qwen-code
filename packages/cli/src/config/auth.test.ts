/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '@qwen-code/qwen-code-core';
import { vi } from 'vitest';
import { validateAuthMethod } from './auth.js';
import * as settings from './settings.js';

// 【補足】このファイルの役割: auth.ts の validateAuthMethod(authType, config?) の単体テスト。
// validateAuthMethod は選んだ認証方式（OpenAI 互換 / Gemini / Anthropic / Vertex AI など）について、
// 必要な API キーや設定が揃っているかを調べ、問題なければ null、足りなければ利用者向けのエラーメッセージを返す。
// 主な呼び出し元: packages/cli/src/validateNonInterActiveAuth.ts（非対話モード起動時）、
// packages/cli/src/ui/commands/doctorChecks.ts（`/doctor` の診断）、packages/cli/src/llm.tsx。
// APIキーの探し方は「modelProviders で指定された envKey」→「settings.env」→「既定の環境変数」などがあり、
// 同じモデル ID が複数プロバイダーにある場合は baseUrl / wireApi で絞り込む。テストはこれらの探索規則を網羅する。
// 【補足】settings.js をモックし、loadSettings() が返す「マージ済み設定（merged）」を各テストで差し替える。
// これにより実際の settings.json を読まずに、任意の設定状態を再現できる。
vi.mock('./settings.js', () => ({
  loadEnvironment: vi.fn(),
  loadSettings: vi.fn().mockReturnValue({
    merged: {},
  }),
}));

// 【補足】afterEach で、各テストが process.env に直接書いた API キーを削除する
// （vi.stubEnv で入れた値は vi.unstubAllEnvs で戻るが、直接代入したものは手動で消す必要がある）。
// テスト間で環境変数が残ると、別のテストが偶然成功してしまうため。
describe('validateAuthMethod', () => {
  beforeEach(() => {
    vi.resetModules();
    // Reset mock to default
    //
    // 日本語
    // モックを既定の状態に戻す。
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {},
    } as ReturnType<typeof settings.loadSettings>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env['OPENAI_API_KEY'];
    delete process.env['CUSTOM_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
    delete process.env['GEMINI_API_KEY_ALTERED'];
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_BASE_URL'];
    delete process.env['GOOGLE_API_KEY'];
    delete process.env['GOOGLE_API_KEY_VERTEX'];
    delete process.env['GOOGLE_CLOUD_PROJECT'];
    delete process.env['IDEALAB_KEY'];
    delete process.env['TOKEN_PLAN_KEY'];
  });

  // 【補足】ここから 4 件: OpenAI 互換（Chat Completions / Responses API の両方）は既定で OPENAI_API_KEY を見ること、
  // 無ければ設定方法を示すエラー文を返すことを確認する。
  it('should return null for USE_OPENAI with default env key', () => {
    process.env['OPENAI_API_KEY'] = 'fake-key';
    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
  });

  it('validates USE_OPENAI_RESPONSES with the default OpenAI API key', () => {
    process.env['OPENAI_API_KEY'] = 'fake-key';

    expect(validateAuthMethod(AuthType.USE_OPENAI_RESPONSES)).toBeNull();
  });

  it('reports the OpenAI API key requirement for USE_OPENAI_RESPONSES', () => {
    expect(validateAuthMethod(AuthType.USE_OPENAI_RESPONSES)).toBe(
      "Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the 'OPENAI_API_KEY' environment variable.",
    );
  });

  it('should return an error message for USE_OPENAI if no API key is available', () => {
    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBe(
      "Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the 'OPENAI_API_KEY' environment variable.",
    );
  });

  // 【補足】modelProviders の各モデル定義には envKey（API キーを読む環境変数名）を指定できる。
  // 現在のモデル（model.name）に対応する envKey の値が、環境変数または settings.env にあれば合格。
  it('should return null for USE_OPENAI with custom envKey from modelProviders', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['CUSTOM_API_KEY'] = 'custom-key';

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
  });

  it('should return null for USE_OPENAI with custom envKey stored in settings.env', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        env: { CUSTOM_API_KEY: 'settings-env-key' },
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
  });

  // 【補足】独自プロバイダー名（idealab）でも providerProtocol で 'openai' 互換と宣言すれば、
  // OpenAI 認証の検証時にそのプロバイダーのモデル定義と envKey が探索対象になることを確認する。
  it('uses providerProtocol mappings to find custom provider env keys', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'qwen3' },
        modelProviders: {
          idealab: [{ id: 'qwen3', envKey: 'IDEALAB_KEY' }],
        },
        providerProtocol: { idealab: 'openai' },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['IDEALAB_KEY'] = 'idealab-key';

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
  });

  // 【補足】wireApi: 'responses'（OpenAI Responses API）のモデル定義でも、Chat 用・Responses 用どちらの認証方式の
  // 事前チェックでも同じ定義を見つけて envKey を確認できることを検証する。
  it('finds the canonical Responses entry during OpenAI preflight', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'gpt-model' },
        modelProviders: {
          openai: [
            { id: 'gpt-model', wireApi: 'responses', envKey: 'CUSTOM_API_KEY' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    vi.stubEnv('CUSTOM_API_KEY', 'responses-key');

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
    expect(validateAuthMethod(AuthType.USE_OPENAI_RESPONSES)).toBeNull();
  });

  // 【補足】同じ ID・同じ URL で wireApi だけ異なる 2 定義がある場合、認証方式に対応する方の envKey を確認する。
  // Chat 用のキーだけ設定されていれば、Responses 側の検証は RESPONSES_KEY の不足を報告する。
  it('checks the effective API credential when both API routes share an id and URL', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'gpt-model', baseUrl: 'https://example.test/v1' },
        modelProviders: {
          openai: [
            {
              id: 'gpt-model',
              baseUrl: 'https://example.test/v1',
              wireApi: 'chat-completions',
              envKey: 'CHAT_KEY',
            },
            {
              id: 'gpt-model',
              baseUrl: 'https://example.test/v1',
              wireApi: 'responses',
              envKey: 'RESPONSES_KEY',
            },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    vi.stubEnv('CHAT_KEY', 'chat-key');
    vi.stubEnv('RESPONSES_KEY', '');

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
    expect(validateAuthMethod(AuthType.USE_OPENAI_RESPONSES)).toContain(
      "'RESPONSES_KEY'",
    );
  });

  it('disambiguates by settings.model.baseUrl when providers share a model id', () => {
    // Two providers with the same id; the persisted baseUrl selects the second.
    // Only the second provider's env key is set, so validation passes only if
    // the lookup honors baseUrl rather than matching the first id entry.
    //
    // 日本語
    // 同じ ID のプロバイダーが 2 つあり、保存済みの baseUrl が 2 番目を選ぶ。
    // 環境変数にあるのは 2 番目のプロバイダーのキーだけ。
    // 最初の ID 一致を使わず、baseUrl を考慮する場合だけ検証は成功する。
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: {
          name: 'qwen3.7-max',
          baseUrl: 'https://idealab.example.com/v1',
        },
        modelProviders: {
          openai: [
            {
              id: 'qwen3.7-max',
              baseUrl: 'https://token-plan.example.com/v1',
              envKey: 'TOKEN_PLAN_KEY',
            },
            {
              id: 'qwen3.7-max',
              baseUrl: 'https://idealab.example.com/v1',
              envKey: 'IDEALAB_KEY',
            },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['IDEALAB_KEY'] = 'idealab-key';

    expect(validateAuthMethod(AuthType.USE_OPENAI)).toBeNull();
  });

  it('reports the selected provider env key when providers share a model id', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: {
          name: 'qwen3.7-max',
          baseUrl: 'https://idealab.example.com/v1',
        },
        modelProviders: {
          openai: [
            {
              id: 'qwen3.7-max',
              baseUrl: 'https://token-plan.example.com/v1',
              envKey: 'TOKEN_PLAN_KEY',
            },
            {
              id: 'qwen3.7-max',
              baseUrl: 'https://idealab.example.com/v1',
              envKey: 'IDEALAB_KEY',
            },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    // No env keys set → error must name the selected (IdeaLab) provider's key.
    //
    // 日本語
    // 環境変数にキーがない場合、エラーには選択した IdeaLab プロバイダーのキー名を出す。
    const result = validateAuthMethod(AuthType.USE_OPENAI);
    expect(result).toContain('IDEALAB_KEY');
    expect(result).not.toContain('TOKEN_PLAN_KEY');
  });

  // 【補足】envKey が宣言されているのに値が無い場合、エラー文にその変数名を含めて利用者に分かるようにする。
  it('should return error with custom envKey hint when modelProviders envKey is set but env var is missing', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const result = validateAuthMethod(AuthType.USE_OPENAI);
    expect(result).toContain('CUSTOM_API_KEY');
  });

  // 【補足】Gemini 方式でも modelProviders.gemini の envKey が使われることを確認する（次のテストはその不足時のエラー）。
  it('should return null for USE_GEMINI with custom envKey', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'gemini-1.5-flash' },
        modelProviders: {
          gemini: [
            { id: 'gemini-1.5-flash', envKey: 'GEMINI_API_KEY_ALTERED' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['GEMINI_API_KEY_ALTERED'] = 'altered-key';

    expect(validateAuthMethod(AuthType.USE_GEMINI)).toBeNull();
  });

  it('should return error with custom envKey for USE_GEMINI when env var is missing', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'gemini-1.5-flash' },
        modelProviders: {
          gemini: [
            { id: 'gemini-1.5-flash', envKey: 'GEMINI_API_KEY_ALTERED' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const result = validateAuthMethod(AuthType.USE_GEMINI);
    expect(result).toContain('GEMINI_API_KEY_ALTERED');
  });

  // 【補足】Qwen OAuth の無料枠は終了したため、選ばれた場合は終了日を含むエラーを返す。
  it('should return an error for QWEN_OAUTH (free tier discontinued)', () => {
    const result = validateAuthMethod(AuthType.QWEN_OAUTH);
    expect(result).toContain('discontinued on 2026-04-15');
  });

  it('should return an error message for an invalid auth method', () => {
    expect(validateAuthMethod('invalid-method')).toBe(
      'Invalid auth method selected.',
    );
  });

  // 【補足】Anthropic 方式ではキーに加えて baseUrl も必須。次のテストは baseUrl 欠落時に設定箇所を示すエラーになることを確認する。
  it('should return null for USE_ANTHROPIC with custom envKey and baseUrl', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'claude-3' },
        modelProviders: {
          anthropic: [
            {
              id: 'claude-3',
              envKey: 'CUSTOM_ANTHROPIC_KEY',
              baseUrl: 'https://api.anthropic.com',
            },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['CUSTOM_ANTHROPIC_KEY'] = 'custom-anthropic-key';

    expect(validateAuthMethod(AuthType.USE_ANTHROPIC)).toBeNull();
  });

  it('should return error for USE_ANTHROPIC when baseUrl is missing', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'claude-3' },
        modelProviders: {
          anthropic: [{ id: 'claude-3', envKey: 'CUSTOM_ANTHROPIC_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['CUSTOM_ANTHROPIC_KEY'] = 'custom-key';

    const result = validateAuthMethod(AuthType.USE_ANTHROPIC);
    expect(result).toContain('modelProviders[].baseUrl');
  });

  // 【補足】ここから Vertex AI。Vertex は API キー（Express モード）か、GOOGLE_CLOUD_PROJECT を設定して
  // ADC（Application Default Credentials: gcloud 等で設定した Google の既定認証情報）を使うかのどちらかで認証できる。
  // ただし独自 envKey を宣言した定義は ADC に切り替えない（別の主体として認証されるのを防ぐため）。
  it('should return null for USE_VERTEX_AI with custom envKey', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'vertex-model' },
        modelProviders: {
          'vertex-ai': [
            { id: 'vertex-model', envKey: 'GOOGLE_API_KEY_VERTEX' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);
    process.env['GOOGLE_API_KEY_VERTEX'] = 'vertex-key';

    expect(validateAuthMethod(AuthType.USE_VERTEX_AI)).toBeNull();
  });

  it('should return null for USE_VERTEX_AI with a project and no API key', () => {
    process.env['GOOGLE_CLOUD_PROJECT'] = 'my-project';

    expect(validateAuthMethod(AuthType.USE_VERTEX_AI)).toBeNull();
  });

  it('should return null for a keyless USE_VERTEX_AI modelProviders entry when a project is set', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        env: { GOOGLE_CLOUD_PROJECT: 'my-project' },
        model: { name: 'vertex-model' },
        modelProviders: {
          'vertex-ai': [{ id: 'vertex-model' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    expect(validateAuthMethod(AuthType.USE_VERTEX_AI)).toBeNull();
  });

  it('should return an error for USE_VERTEX_AI with neither an API key nor a project', () => {
    const result = validateAuthMethod(AuthType.USE_VERTEX_AI);

    expect(result).toContain('GOOGLE_API_KEY');
    // The first error a Vertex user hits must name the keyless alternative,
    // otherwise the advice is "set a key", which forces Express mode.
    //
    // 日本語
    // Vertex 利用時に最初に出るエラーは、キーが不要な代替手段に触れる必要がある。
    // 「キーを設定」とだけ案内すると Express モードの利用を強いてしまう。
    expect(result).toContain('GOOGLE_CLOUD_PROJECT');
  });

  it('should keep requiring the declared envKey for USE_VERTEX_AI even when a project is set', () => {
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        env: { GOOGLE_CLOUD_PROJECT: 'my-project' },
        model: { name: 'vertex-model' },
        modelProviders: {
          'vertex-ai': [{ id: 'vertex-model', envKey: 'MY_VERTEX_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const result = validateAuthMethod(AuthType.USE_VERTEX_AI);

    expect(result).toContain('MY_VERTEX_KEY');
    // The entry never takes the ADC path, so pointing at a project would be
    // advice that cannot work.
    //
    // 日本語
    // この項目は ADC を使わないため、プロジェクトを指定するよう案内しても
    // 解決しない。
    expect(result).not.toContain('GOOGLE_CLOUD_PROJECT');
  });

  // 【補足】空白だけのプロジェクト ID は未設定とみなす（trim してから判定している）。
  it('should not treat a whitespace-only project as configured', () => {
    process.env['GOOGLE_CLOUD_PROJECT'] = '   ';

    expect(validateAuthMethod(AuthType.USE_VERTEX_AI)).toContain(
      'GOOGLE_API_KEY',
    );
  });

  // 【補足】Config を渡した場合、設定ファイルの model.name ではなく実行時の Config が持つモデル
  // （CLI の --model などで上書きされたもの）を基準に envKey を探すことを確認する。
  it('should use config.getModelsConfig().getModel() when Config is provided', () => {
    // Settings has a different model
    //
    // 日本語
    // 設定ファイルには別のモデルが指定されている。
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'settings-model' },
        modelProviders: {
          openai: [
            { id: 'settings-model', envKey: 'SETTINGS_API_KEY' },
            { id: 'cli-model', envKey: 'CLI_API_KEY' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    // Mock Config object that returns a different model (e.g., from CLI args)
    //
    // 日本語
    // CLI 引数などから別のモデルを返す Config オブジェクトのモックを作る。
    const mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue('cli-model'),
        getGenerationConfig: vi.fn().mockReturnValue({}),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    // Set the env key for the CLI model, not the settings model
    //
    // 日本語
    // 設定ファイル上のモデルではなく、CLI で指定したモデルの環境変数キーを設定する。
    process.env['CLI_API_KEY'] = 'cli-key';

    // Should use 'cli-model' from config.getModelsConfig().getModel(), not 'settings-model'
    //
    // 日本語
    // 'settings-model' ではなく、config.getModelsConfig().getModel() の 'cli-model' を使うはず。
    const result = validateAuthMethod(AuthType.USE_OPENAI, mockConfig);
    expect(result).toBeNull();
    expect(mockConfig.getModelsConfig).toHaveBeenCalled();
  });

  it('should fail validation when Config provides different model without matching env key', () => {
    // Clean up any existing env keys first
    //
    // 日本語
    // 先に既存の環境変数キーを取り除く。
    delete process.env['CLI_API_KEY'];
    delete process.env['SETTINGS_API_KEY'];
    delete process.env['OPENAI_API_KEY'];

    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'settings-model' },
        modelProviders: {
          openai: [
            { id: 'settings-model', envKey: 'SETTINGS_API_KEY' },
            { id: 'cli-model', envKey: 'CLI_API_KEY' },
          ],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue('cli-model'),
        getGenerationConfig: vi.fn().mockReturnValue({}),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    // Don't set CLI_API_KEY - validation should fail
    //
    // 日本語
    // CLI_API_KEY を設定しないため、検証は失敗するはず。
    const result = validateAuthMethod(AuthType.USE_OPENAI, mockConfig);
    expect(result).not.toBeNull();
    expect(result).toContain('CLI_API_KEY');
  });

  // Regression test for #3171: validation must accept the API key resolved
  // into generationConfig.apiKey (e.g. from --openai-api-key) instead of
  // requiring an OPENAI_API_KEY env var.
  //
  // 日本語
  // #3171 の回帰テスト。検証は環境変数 OPENAI_API_KEY を必須にせず、
  // --openai-api-key などで解決済みの generationConfig.apiKey の
  // API キーを受け付ける必要がある。
  it('should accept API key resolved into generationConfig from CLI flag', () => {
    delete process.env['OPENAI_API_KEY'];
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {},
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue('gpt-4'),
        getGenerationConfig: vi
          .fn()
          .mockReturnValue({ apiKey: 'cli-provided-key' }),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const result = validateAuthMethod(AuthType.USE_OPENAI, mockConfig);
    expect(result).toBeNull();
  });

  // Regression test for #3171: when a modelProvider has a custom envKey but
  // the user passes --openai-api-key on the CLI, the resolver picks the CLI
  // value. Validation should match the resolver and accept it instead of
  // demanding the env var.
  //
  // 日本語
  // #3171 の回帰テスト。modelProvider にカスタム envKey があっても、
  // ユーザーが CLI で --openai-api-key を指定すると、解決処理は CLI の値を選ぶ。
  // 検証側も同じ値を受け付け、
  // 環境変数の指定を必須にしない。
  it('should accept CLI-resolved key even when modelProvider declares a custom envKey', () => {
    delete process.env['CUSTOM_API_KEY'];
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue('custom-model'),
        getGenerationConfig: vi
          .fn()
          .mockReturnValue({ apiKey: 'cli-provided-key' }),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const result = validateAuthMethod(AuthType.USE_OPENAI, mockConfig);
    expect(result).toBeNull();
  });

  it('should accept runtime-resolved settings key when modelProvider declares a custom envKey', () => {
    delete process.env['CUSTOM_API_KEY'];
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        security: { auth: { apiKey: 'settings-fallback-key' } },
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const mockConfig = {
      getModelsConfig: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue('custom-model'),
        getGenerationConfig: vi
          .fn()
          .mockReturnValue({ apiKey: 'settings-fallback-key' }),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const result = validateAuthMethod(AuthType.USE_OPENAI, mockConfig);
    expect(result).toBeNull();
  });

  it('should keep no-config validation strict for missing custom envKey', () => {
    delete process.env['CUSTOM_API_KEY'];
    vi.mocked(settings.loadSettings).mockReturnValue({
      merged: {
        security: { auth: { apiKey: 'settings-fallback-key' } },
        model: { name: 'custom-model' },
        modelProviders: {
          openai: [{ id: 'custom-model', envKey: 'CUSTOM_API_KEY' }],
        },
      },
    } as unknown as ReturnType<typeof settings.loadSettings>);

    const result = validateAuthMethod(AuthType.USE_OPENAI);
    expect(result).toContain('CUSTOM_API_KEY');
  });
});

// 【補足】Qwen サブスクリプション認証は API キー不要。DEV 環境変数（開発モード）の有無・値に関係なく合格することを確認する。
// vi.stubEnv('DEV', false) で一度登録しておくと、afterEach の vi.unstubAllEnvs() で元の値に戻せる。
describe('Qwen Subscription authentication', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, 'false', 'true'])(
    'accepts subscription auth without an API key when DEV=%s',
    (dev) => {
      vi.stubEnv('DEV', false);
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      expect(validateAuthMethod('qwen-subscription')).toBeNull();
    },
  );
});
