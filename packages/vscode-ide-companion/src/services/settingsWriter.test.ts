/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: settingsWriter.ts のユニットテスト。
// settingsWriter は VS Code 拡張の認証 UI（webview/providers/WebViewProvider.ts）から呼ばれ、
// CLI と共有するグローバル設定ファイル ~/.qwen/settings.json に API キー（env）・モデル一覧
// （modelProviders）・選択中の認証方式やモデルを書き込む。CLI は次回起動時にこれを読む。
// テストは実ファイル（OS の一時ディレクトリ内の settings.json）を使い、主に次を検証する:
//   - 既存設定のプレースホルダー（`${ENV_KEY}` 形式の環境変数参照）を壊さずに書き戻すこと
//   - CLI が管理する他の設定項目（reasoningEffort など）を消さないこと
//   - JSONC（コメント・末尾カンマ付き JSON）の読み込み、壊れたファイルを上書きしないこと
//   - プロトタイプ汚染・キー注入といった不正入力への防御、原子的書き込み
//   - 認証情報のクリアと、失敗時のロールバック用スナップショット
// 秘密情報のように見える値はすべて 'test-only-...' や 'sk-test' などのダミー。

// 【補足】設定ファイルのパスを一時ディレクトリへ向けるためのモック関数（vi.hoisted で巻き上げ対応）。
const { mockGetGlobalSettingsPath } = vi.hoisted(() => ({
  mockGetGlobalSettingsPath: vi.fn(),
}));

// 【補足】core パッケージは本物を使いつつ、2 か所だけ差し替える:
//   - applyProviderInstallPlan: 本物の実装をそのまま呼ぶスパイ（vi.fn(実装)）にして、
//     テストから戻り値（mock.results）を覗けるようにする
//   - Storage.getGlobalSettingsPath: 本物の ~/.qwen/settings.json ではなく一時ファイルを返させる
//     （開発者の実際の設定を書き換えてしまわないため）
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    applyProviderInstallPlan: vi.fn(actual.applyProviderInstallPlan),
    Storage: {
      ...actual.Storage,
      getGlobalSettingsPath: mockGetGlobalSettingsPath,
    },
  };
});

import {
  AuthType,
  applyProviderInstallPlan,
  buildInstallPlan,
  customProvider,
  generateCustomEnvKey,
  getModelsForProviderProtocol,
  ModelRegistry,
  type ModelProvidersConfig,
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_GLOBAL_BASE_URL,
  type ProviderInstallPlan,
} from '@qwen-code/qwen-code-core';
import { CODING_PLAN_ENV_KEY } from './subscriptionPlanDefinitions.js';
import {
  applyProviderInstallPlanToFile,
  clearPersistedAuth,
  readQwenSettingsForVSCode,
  restoreSettingsSnapshot,
  resolveProviderSettings,
  snapshotSettingsForRollback,
  writeCodingPlanConfig,
  writeModelProvidersConfig,
} from './settingsWriter.js';

describe('settingsWriter', () => {
  let tempDir: string;
  let settingsPath: string;

  // 【補足】テストごとに新しい一時ディレクトリを作り、その中の .qwen/settings.json を設定ファイルとする
  // （ファイル自体はまだ作らない。必要なテストが自分で書き込む）。
  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-vscode-settings-'));
    settingsPath = path.join(tempDir, '.qwen', 'settings.json');
    mockGetGlobalSettingsPath.mockReturnValue(settingsPath);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】プレースホルダー保持の検証。2 プロトコル × キー更新の有無 × 値の出どころ（シェルの環境変数 /
  // settings.json の env）の 8 通りを it.each で網羅する（flatMap で組み合わせを生成）。
  // 設定ファイルでは customHeaders に `${ENV_KEY}` という参照を書いておき、実際のキーは env に置く。
  // 拡張から再設定（applyProviderInstallPlanToFile）したとき、期待するのは:
  //   - env[envKey] だけが新しい API キーに更新される
  //   - modelProviders の内容はファイル上では元のまま（プレースホルダー `${...}` も維持）。
  //     展開済みの実キーがヘッダーにベタ書きされると、秘密情報の露出やキー更新漏れの原因になる
  //   - 一方、実行時の展開結果（applyProviderInstallPlan の戻り値）では、選択モデルも
  //     兄弟モデル（sibling）もヘッダーが新しいキーになっている
  it.each(
    [AuthType.USE_OPENAI, AuthType.USE_ANTHROPIC].flatMap((protocol) =>
      [true, false].flatMap((rotate) =>
        ['shell', 'settings'].map((source) => ({ protocol, rotate, source })),
      ),
    ),
  )(
    'preserves credential placeholders for $protocol (rotate=$rotate, source=$source)',
    async ({ protocol, rotate, source }) => {
      const baseUrl = 'https://rotation.example/v1';
      const envKey = generateCustomEnvKey(protocol, baseUrl);
      const placeholder = '${' + envKey + '}';
      vi.stubEnv(envKey, source === 'shell' ? 'test-only-old' : undefined);
      const raw = {
        env: { [envKey]: 'test-only-old' },
        modelProviders: {
          [protocol]: ['selected', 'sibling'].map((id) => ({
            id,
            name: id,
            baseUrl,
            envKey,
            generationConfig: { customHeaders: { 'X-Key': placeholder } },
          })),
        },
      };
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(raw));
      try {
        const apiKey = rotate ? 'test-only-new' : 'test-only-old';
        const view = resolveProviderSettings(raw);
        const plan = buildInstallPlan(
          customProvider,
          { protocol, baseUrl, modelIds: ['selected'], apiKey },
          getModelsForProviderProtocol(
            view['modelProviders'] as ModelProvidersConfig,
            protocol,
          ),
        );
        await applyProviderInstallPlanToFile(plan);
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        expect(saved.env[envKey]).toBe(apiKey);
        expect(saved.modelProviders[protocol]).toEqual(
          raw.modelProviders[protocol],
        );
        const result = await vi.mocked(applyProviderInstallPlan).mock
          .results[0]!.value;
        expect(result.updatedModelProviders[protocol]).toHaveLength(2);
        for (const model of result.updatedModelProviders[protocol]!) {
          expect(model.generationConfig?.customHeaders?.['X-Key']).toBe(apiKey);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】旧形式のプロバイダー区分 'openai-responses'（OpenAI Responses API 用）に、id・baseUrl・envKey まで
  // すべてプレースホルダーで書かれたモデルがある状態から、同じモデルを再設定するケース。
  // 新しい形式では openai 区分に wireApi: 'responses' 付きで置くので、期待する結果は:
  //   - 対象モデルは openai 区分へ移り（プレースホルダーはそのまま）、旧区分には sibling だけが残る
  //   - 新しいキーは envKey の参照先（VSCODE_COMPAT_KEY）に書かれる
  //   - ModelRegistry で引いたときに旧区分の古いエントリが優先される（stale winner）ことがなく、
  //     新しいキーで解決される
  // 値の出どころ（シェル / settings.json の env）の両方で確認する。
  it.each(['shell', 'settings'])(
    'reconfigures a released route with %s placeholders without leaving a stale winner',
    async (source) => {
      const env = {
        VSCODE_COMPAT_URL: 'https://compat.example/v1',
        VSCODE_COMPAT_ID: 'saved',
        VSCODE_COMPAT_REF: 'VSCODE_COMPAT_KEY',
        VSCODE_COMPAT_KEY: 'test-only-old',
      };
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, source === 'shell' ? value : undefined);
      }
      const rawModel = {
        id: '${VSCODE_COMPAT_ID}',
        baseUrl: '${VSCODE_COMPAT_URL}',
        envKey: '${VSCODE_COMPAT_REF}',
        generationConfig: {
          customHeaders: { 'X-Key': '${VSCODE_COMPAT_KEY}' },
        },
      };
      const sibling = {
        id: 'keep',
        baseUrl: 'https://sibling.example/v1',
        envKey: 'SIBLING_KEY',
        generationConfig: {
          customHeaders: { 'X-Key': '${VSCODE_COMPAT_KEY}' },
        },
      };
      const raw = {
        $version: 4,
        env: source === 'settings' ? env : {},
        modelProviders: { 'openai-responses': [rawModel, sibling] },
      };
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(raw));
      try {
        const view = resolveProviderSettings(raw);
        const plan = buildInstallPlan(
          customProvider,
          {
            wireApi: 'responses',
            baseUrl: env.VSCODE_COMPAT_URL,
            modelIds: ['saved'],
            apiKey: 'test-only-new',
          },
          getModelsForProviderProtocol(
            view['modelProviders'] as ModelProvidersConfig,
            AuthType.USE_OPENAI,
          ),
        );
        expect(plan.env).toEqual({ VSCODE_COMPAT_KEY: 'test-only-new' });
        await applyProviderInstallPlanToFile(plan);
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        expect(saved.modelProviders['openai-responses']).toEqual([sibling]);
        expect(saved.modelProviders.openai[0]).toMatchObject({
          ...rawModel,
          wireApi: 'responses',
        });
        expect(saved.env.VSCODE_COMPAT_KEY).toBe('test-only-new');
        const result = await vi.mocked(applyProviderInstallPlan).mock
          .results[0]!.value;
        expect(
          result.updatedModelProviders['openai-responses']?.[0]
            ?.generationConfig?.customHeaders?.['X-Key'],
        ).toBe('test-only-new');
        const registry = new ModelRegistry(result.updatedModelProviders);
        expect(
          registry.getModel(
            AuthType.USE_OPENAI_RESPONSES,
            'saved',
            env.VSCODE_COMPAT_URL,
          ),
        ).toMatchObject({
          envKey: 'VSCODE_COMPAT_KEY',
          generationConfig: { customHeaders: { 'X-Key': 'test-only-new' } },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】旧区分 'openai-responses' と新区分 openai（wireApi: 'responses'）に同じモデルが重複している場合、
  // 再設定で旧区分の重複を削除し、Responses API 用のモデルが 1 件だけになることを確認する。
  // ファイル内の区分の並び順（旧が先か後か）に依存しないことも it.each で確かめている。
  it.each([true, false])(
    'removes an identical released duplicate without placeholders (legacy first=%s)',
    async (legacyFirst) => {
      vi.stubEnv('VSCODE_DUPLICATE_KEY', 'test-only-old');
      const model = {
        id: 'same',
        baseUrl: 'https://duplicate.example/v1',
        envKey: 'VSCODE_DUPLICATE_KEY',
      };
      const canonical = { ...model, wireApi: 'responses' };
      const modelProviders = legacyFirst
        ? { 'openai-responses': [model], openai: [canonical] }
        : { openai: [canonical], 'openai-responses': [model] };
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ $version: 4, modelProviders }),
      );
      try {
        const plan = buildInstallPlan(
          customProvider,
          {
            baseUrl: model.baseUrl,
            modelIds: ['same'],
            wireApi: 'responses',
            apiKey: 'test-only-new',
          },
          getModelsForProviderProtocol(modelProviders, AuthType.USE_OPENAI),
        );
        await applyProviderInstallPlanToFile(plan);
        const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        expect(saved.modelProviders['openai-responses']).toEqual([]);
        expect(
          new ModelRegistry(saved.modelProviders).getModelsForAuthType(
            AuthType.USE_OPENAI_RESPONSES,
          ),
        ).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】Coding Plan（Alibaba Cloud のサブスクリプション）をグローバルリージョンで設定したとき、
  // providerMetadata にリージョンと baseUrl が記録され、model.baseUrl もグローバル側になることを確認する。
  it('persists the selected Coding Plan region metadata', () => {
    writeCodingPlanConfig('global', 'coding-plan-key');

    const settings = JSON.parse(
      fs.readFileSync(settingsPath, 'utf-8'),
    ) as Record<string, Record<string, Record<string, unknown>>>;

    expect(settings.providerMetadata?.['coding-plan']).toMatchObject({
      region: 'global',
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
    });
    // model.baseUrl must follow the selected region, not the China default.
    // （model.baseUrl は、既定の中国リージョンではなく、選択したリージョンに合わせなければならない）
    expect(settings.model).toMatchObject({
      baseUrl: CODING_PLAN_GLOBAL_BASE_URL,
    });
  });

  // 【補足】settings.json の model セクションのうち、このテストで扱う項目の型。
  // name と baseUrl は拡張が書き換える項目、reasoningEffort と maxSessionTurns は CLI 側が管理する項目。
  type ModelSettings = {
    name?: string;
    baseUrl?: string;
    reasoningEffort?: string;
    maxSessionTurns?: number;
  };

  // 【補足】CLI で設定済みの model セクション（name・baseUrl に加え CLI 管理の項目も持つ）を書いておくヘルパー。
  // 拡張からの書き込み後に、CLI 管理の項目が消えずに残るかを確認するために使う。
  const writeCliManagedModelSettings = () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        model: {
          name: 'cli-model',
          baseUrl: 'https://old.example/v1',
          reasoningEffort: 'high',
          maxSessionTurns: 40,
        },
      }),
    );
  };

  const readModelSettings = () =>
    (
      JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
        model: ModelSettings;
      }
    ).model;

  // 【補足】Coding Plan を書き込むとき、model セクションを丸ごと置き換えず、
  // name と baseUrl だけを更新して CLI 管理の項目を残すことを確認する。
  it('preserves sibling model settings when writing a Coding Plan', () => {
    writeCliManagedModelSettings();

    writeCodingPlanConfig('china', 'coding-plan-key');

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
      model: ModelSettings;
      modelProviders: Record<string, Array<{ id: string; baseUrl: string }>>;
    };

    // Only name and its paired baseUrl change; the CLI-owned keys survive.
    // （変わるのは name と対になる baseUrl だけで、CLI が管理するキーは残る）
    expect(settings.model).toEqual({
      name: settings.modelProviders[AuthType.USE_OPENAI]?.[0]?.id,
      baseUrl: CODING_PLAN_CHINA_BASE_URL,
      reasoningEffort: 'high',
      maxSessionTurns: 40,
    });
  });

  // 【補足】API キー方式でモデルを設定した場合も同様に、CLI 管理の項目を残しつつ、
  // model.baseUrl には modelProviders マップ上の対象モデルの URL が入ることを確認する。
  it('preserves sibling model settings when writing api-key providers', () => {
    writeCliManagedModelSettings();

    // A non-default URL so the assertion below can only pass by reading the
    // map — the fallback literal would satisfy it otherwise.
    //
    // 日本語
    // 既定値ではない URL を使うことで、下のアサーションはマップから値を読んだ場合にしか通らない。
    // 既定値の URL を使うと、フォールバック用の固定値でも通ってしまい検証にならない。
    writeModelProvidersConfig({
      apiKey: 'manual-key',
      modelProviders: { 'gpt-4o': 'https://gateway.example/v1' },
      activeModel: 'gpt-4o',
    });

    expect(readModelSettings()).toEqual({
      name: 'gpt-4o',
      baseUrl: 'https://gateway.example/v1',
      reasoningEffort: 'high',
      maxSessionTurns: 40,
    });
  });

  // 【補足】選択中のモデルがマップに無い場合は、OpenAI の既定 URL（https://api.openai.com/v1）を使う。
  it('falls back to the default baseUrl when the active model is absent from the map', () => {
    writeCliManagedModelSettings();

    writeModelProvidersConfig({
      apiKey: 'manual-key',
      modelProviders: { 'qwen3.5-plus': 'https://dashscope.example/v1' },
      activeModel: 'gpt-4o',
    });

    expect(readModelSettings()).toEqual({
      name: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      reasoningEffort: 'high',
      maxSessionTurns: 40,
    });
  });

  // 【補足】Coding Plan から API キー方式へ切り替えたときの後始末を確認する:
  //   - Coding Plan 用の環境変数キーと codingPlan 設定は削除され、OPENAI_API_KEY が設定される
  //   - model は新しいモデルに切り替わる
  //   - ただし modelProviders 内の Coding Plan のモデル定義は削除せず残す
  //     （【推測】ユーザーが後で Coding Plan に戻せるようにするため、勝手に消さない）
  it('clears stale coding plan metadata when writing api-key providers', () => {
    writeCodingPlanConfig('china', 'coding-plan-key');

    writeModelProvidersConfig({
      apiKey: 'manual-key',
      modelProviders: {
        'gpt-4o': 'https://api.openai.com/v1',
      },
      activeModel: 'gpt-4o',
    });

    const settings = JSON.parse(
      fs.readFileSync(settingsPath, 'utf-8'),
    ) as Record<string, unknown>;
    const env = settings.env as Record<string, string>;
    const modelProviders = settings.modelProviders as Record<string, unknown>;
    const openaiModels = modelProviders[AuthType.USE_OPENAI] as Array<
      Record<string, string>
    >;

    expect(env.OPENAI_API_KEY).toBe('manual-key');
    expect(env[CODING_PLAN_ENV_KEY]).toBeUndefined();
    expect(settings.codingPlan).toBeUndefined();
    expect(settings.model).toEqual({
      name: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
    });
    // The new entry must be present
    // （新しいエントリが存在しなければならない）
    expect(openaiModels[0]).toEqual({
      id: 'gpt-4o',
      name: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      envKey: 'OPENAI_API_KEY',
    });
    // Non-target entries (Coding Plan) are preserved, not silently deleted
    // （対象外のエントリ（Coding Plan）は黙って削除されず、残されている）
    const preserved = openaiModels.filter(
      (m) => m.envKey === CODING_PLAN_ENV_KEY,
    );
    expect(preserved.length).toBeGreaterThan(0);
  });

  it('preserves existing OpenAI models when the file is still in the reverted #5089 V5 shape', () => {
    // Simulate a settings.json migrated to $version: 5 (the { protocol, models }
    // wrapper) that the CLI v5->v4 migration has not yet rewritten. The
    // extension reads/writes directly, so findOpenaiModels must tolerate the V5
    // shape on read or the pre-existing user model is silently dropped.
    //
    // 日本語
    // $version: 5（{ protocol, models } で包む形式）へ移行済みで、まだ CLI の v5→v4 移行で
    // 書き直されていない settings.json を再現する。拡張はファイルを直接読み書きするので、
    // findOpenaiModels は読み込み時に V5 形式も受け付けなければならない。そうしないと
    // 既存のユーザーモデルが黙って消えてしまう。
    // 【補足】#5089 は V5 形式を導入した変更で、後に取り消された（reverted）。
    // そのため V5 形式のファイルが一部の利用者の手元に残っている可能性がある。
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        $version: 5,
        modelProviders: {
          [AuthType.USE_OPENAI]: {
            protocol: 'openai',
            models: [
              {
                id: 'user-model',
                name: 'user-model',
                baseUrl: 'https://api.example.com/v1',
                envKey: 'OPENAI_API_KEY',
              },
            ],
          },
        },
      }),
    );

    writeCodingPlanConfig('china', 'coding-plan-key');

    const settings = JSON.parse(
      fs.readFileSync(settingsPath, 'utf-8'),
    ) as Record<string, unknown>;
    const modelProviders = settings.modelProviders as Record<string, unknown>;
    const openaiModels = modelProviders[AuthType.USE_OPENAI] as Array<
      Record<string, string>
    >;

    // The pre-existing user model must survive the coding-plan write, and the
    // result is written back in the V4 array shape.
    //
    // 日本語
    // 既存のユーザーモデルは Coding Plan の書き込み後も残っていなければならず、
    // 結果は V4 の配列形式で書き戻される。
    expect(Array.isArray(openaiModels)).toBe(true);
    expect(openaiModels.some((m) => m.id === 'user-model')).toBe(true);
  });

  // 【補足】Coding Plan → API キー方式へ切り替えた後、readQwenSettingsForVSCode()（拡張の設定画面に
  // 現在の状態を表示するための読み込み）が API キー方式として読めることを確認する。
  // codingPlanRegion は前回選んだリージョンとして残る。
  it('reads an api-key configuration after switching away from coding plan', () => {
    writeCodingPlanConfig('china', 'coding-plan-key');

    writeModelProvidersConfig({
      apiKey: 'manual-key',
      modelProviders: {
        'gpt-4o': 'https://api.openai.com/v1',
      },
      activeModel: 'gpt-4o',
    });

    expect(readQwenSettingsForVSCode()).toEqual({
      provider: 'api-key',
      apiKey: 'manual-key',
      codingPlanRegion: 'china',
    });
  });

  // 【補足】applyProviderInstallPlanToFile() は、core が組み立てた「インストール計画」
  // （ProviderInstallPlan: 書き込む env、認証方式、選択モデル、modelProviders のマージ方法など）を
  // settings.json に適用する関数。ここではその書き込み結果と安全性を検証する。
  describe('applyProviderInstallPlanToFile', () => {
    // 【補足】基本動作。env のキー、security.auth.selectedType（認証方式）、model.name、
    // modelProviders がそれぞれ正しい場所に書かれることを確認する。
    // mergeStrategy 'prepend-and-remove-owned' は「ownsModel が true を返す既存モデルを削除し、
    // 新しいモデルを先頭に追加する」マージ方法。
    it('writes env, auth selection, and model providers to settings.json', async () => {
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { TEST_API_KEY: 'sk-test' },
        modelSelection: { modelId: 'gpt-4o' },
        modelProviders: [
          {
            authType: AuthType.USE_OPENAI,
            models: [{ id: 'gpt-4o', envKey: 'TEST_API_KEY' }],
            mergeStrategy: 'prepend-and-remove-owned',
            ownsModel: (m) => m.envKey === 'TEST_API_KEY',
          },
        ],
      };

      await applyProviderInstallPlanToFile(plan);

      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(written.env.TEST_API_KEY).toBe('sk-test');
      expect(written.security.auth.selectedType).toBe(AuthType.USE_OPENAI);
      expect(written.model.name).toBe('gpt-4o');
      expect(written.modelProviders[AuthType.USE_OPENAI]).toEqual([
        { id: 'gpt-4o', envKey: 'TEST_API_KEY' },
      ]);
    });

    it('writes a custom baseUrl while preserving sibling model settings', async () => {
      writeCliManagedModelSettings();

      // Non-default endpoint: only the plan's baseUrl can produce this value.
      // （既定ではないエンドポイント。この値は計画の baseUrl からしか生まれない）
      const baseUrl = 'https://gateway.example/v1';
      const plan = buildInstallPlan(customProvider, {
        protocol: AuthType.USE_OPENAI,
        baseUrl,
        modelIds: ['gpt-4o'],
        apiKey: 'manual-key',
      });

      await applyProviderInstallPlanToFile(plan);

      expect(readModelSettings()).toEqual({
        name: 'gpt-4o',
        baseUrl,
        reasoningEffort: 'high',
        maxSessionTurns: 40,
      });
    });

    it('clears a stale model.baseUrl when the plan selects by model id only', async () => {
      writeCliManagedModelSettings();

      // Subscription installs select by model id alone, so no baseUrl flows
      // through the plan. The empty-string tombstone must survive JSON
      // serialization — dropping the key would leave the stale URL in place.
      //
      // 日本語
      // サブスクリプションのインストールはモデル ID だけで選択するので、計画には baseUrl が含まれない。
      // そのため「削除済み」を表す空文字の墓標（tombstone）が JSON 化の後も残っていなければならない。
      // キーごと落としてしまうと、古い URL がそのまま残ってしまう。
      // 【補足】undefined のプロパティは JSON.stringify で消えるので、空文字 '' で「値なし」を明示している。
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        modelSelection: { modelId: 'gpt-4o' },
      };

      await applyProviderInstallPlanToFile(plan);

      expect(readModelSettings()).toEqual({
        name: 'gpt-4o',
        baseUrl: '',
        reasoningEffort: 'high',
        maxSessionTurns: 40,
      });
    });

    it('strips a runtime snapshot prefix before persisting model.name', async () => {
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { TEST_API_KEY: 'sk-test' },
        // A runtime snapshot id must never reach disk — the adapter's setValue
        // guard strips it back to the bare model id.
        //
        // 日本語
        // 実行時スナップショットの ID はディスクに書かれてはならない。アダプターの setValue に
        // ある防御処理が、素のモデル ID に戻す。
        // 【補足】`$runtime|<authType>|<modelId>` は、CLI が実行中に一時的に作るモデル ID の形式。
        // これが settings.json に保存されると、次回起動時に存在しないモデルを指してしまう。
        modelSelection: { modelId: '$runtime|openai|gpt-4o' },
        modelProviders: [
          {
            authType: AuthType.USE_OPENAI,
            models: [{ id: 'gpt-4o', envKey: 'TEST_API_KEY' }],
            mergeStrategy: 'prepend-and-remove-owned',
            ownsModel: (m) => m.envKey === 'TEST_API_KEY',
          },
        ],
      };

      await applyProviderInstallPlanToFile(plan);

      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(written.model.name).toBe('gpt-4o');
    });

    // 【補足】接頭辞が二重に付いた ID（`$runtime|openai|$runtime|openai|gpt-4o`）も、
    // すべて取り除いて素の ID にすることを確認する。
    it('collapses stacked runtime snapshot prefixes before persisting model.name', async () => {
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { TEST_API_KEY: 'sk-test' },
        modelSelection: { modelId: '$runtime|openai|$runtime|openai|gpt-4o' },
        modelProviders: [
          {
            authType: AuthType.USE_OPENAI,
            models: [{ id: 'gpt-4o', envKey: 'TEST_API_KEY' }],
            mergeStrategy: 'prepend-and-remove-owned',
            ownsModel: (m) => m.envKey === 'TEST_API_KEY',
          },
        ],
      };

      await applyProviderInstallPlanToFile(plan);

      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(written.model.name).toBe('gpt-4o');
    });

    it('rejects __proto__ in install-plan env keys (prototype-pollution guard)', async () => {
      // {__proto__: 'x'} literal sets the object's prototype rather than a
      // real property, so build the env via defineProperty to land an actual
      // "__proto__" own-property that survives Object.entries.
      //
      // 日本語
      // オブジェクトリテラルの {__proto__: 'x'} は、普通のプロパティではなくオブジェクトの
      // プロトタイプを設定してしまう。そこで defineProperty を使って env を作り、
      // Object.entries でも列挙される本物の "__proto__" という自前プロパティを置く。
      // 【補足】プロトタイプ汚染（prototype pollution）とは、`obj['__proto__'][key] = value` のような
      // 書き込みで Object.prototype が書き換わり、全オブジェクトに意図しないプロパティが生える攻撃。
      // settingsWriter はこうした予約セグメントを含むキーを拒否する必要がある。
      const env: Record<string, string> = {};
      Object.defineProperty(env, '__proto__', {
        value: 'polluted',
        enumerable: true,
        writable: true,
        configurable: true,
      });
      const plan: ProviderInstallPlan = {
        providerId: 'evil',
        authType: AuthType.USE_OPENAI,
        env,
      };

      await expect(applyProviderInstallPlanToFile(plan)).rejects.toThrow(
        /reserved segment/,
      );
      // Ensure prototype was not polluted by the failed call
      // （失敗した呼び出しによってプロトタイプが汚染されていないことを確認する）
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    // 【補足】`env.NEW_KEY` に書くには env がオブジェクトである必要がある。手編集などで env が文字列に
    // なっている場合、勝手にオブジェクトで上書きせずエラーにし、元の値を残すことを確認する
    // （ユーザーの設定を黙って消さないため）。
    it('rejects writes that would overwrite an intermediate scalar segment', async () => {
      // Hand-edited settings with `env` as a string (legacy / mistake).
      // （`env` が文字列になっている手編集の設定。古い形式、あるいは書き間違い）
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ env: 'legacy-string' }),
        'utf-8',
      );
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { NEW_KEY: 'value' },
      };

      await expect(applyProviderInstallPlanToFile(plan)).rejects.toThrow(
        /segment "env" is a string/,
      );
      // Original scalar must be untouched
      // （元のスカラー値は変更されていてはならない）
      const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(after.env).toBe('legacy-string');
    });

    // 【補足】settings.json が壊れている（JSON として解析できない）場合、空の設定 {} とみなして
    // 上書きすると、ユーザーの全設定が失われる。そこでエラーにして、ファイルはそのまま残す。
    it('throws on malformed settings file instead of silently overwriting it', async () => {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      // Note the broken bracket — neither comments nor trailing commas fix it.
      // （括弧が閉じていない点に注意。コメントや末尾カンマの許容では直らない壊れ方）
      fs.writeFileSync(settingsPath, '{ "broken": [1, 2', 'utf-8');
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { K: 'v' },
      };

      await expect(applyProviderInstallPlanToFile(plan)).rejects.toThrow();
      // Bad file is preserved, not silently clobbered with {}
      // （壊れたファイルは保持され、黙って {} で上書きされていない）
      expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{ "broken": [1, 2');
    });

    // 【補足】settings.json は人が手で編集するので、コメントや末尾カンマを含む JSONC 形式でも読めること、
    // その際に文字列の中の ",]" を末尾カンマと誤認して削らないことを確認する。
    // （書き戻すときは標準の JSON になるので、コメント自体は保持されない）
    it('parses JSONC with trailing commas (and preserves comma inside strings)', async () => {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      // Comments + trailing commas + a string containing a literal ",]".
      // （コメント + 末尾カンマ + 文字どおりの ",]" を含む文字列）
      const jsonc = `{
  // hand-edited
  "preserveMe": ",]",
  "list": [1, 2,],
}`;
      fs.writeFileSync(settingsPath, jsonc, 'utf-8');
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { K: 'v' },
      };

      await applyProviderInstallPlanToFile(plan);

      const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(after.preserveMe).toBe(',]'); // literal preserved, not corrupted （文字どおり保持され壊れていない）
      expect(after.list).toEqual([1, 2]);
      expect(after.env.K).toBe('v');
    });

    it('treats \\uXXXX as a 6-char escape (no parser differential / key injection)', async () => {
      // If the JSONC string scanner stepped past the backslash with j+=2 for
      // every escape, `"` would leave `0022` in the buffer and the next
      // `"` would close the string early — letting an attacker inject extra
      // top-level keys (e.g. env.NODE_OPTIONS) into settings.json.
      // The corrected scanner consumes \uXXXX as 6 chars, so the value stays
      // a single string with a literal `"` in the middle.
      //
      // 日本語
      // JSONC の文字列走査処理が、すべてのエスケープでバックスラッシュから j+=2 だけ進めていたとすると、
      // `"`（"）では `0022` がバッファに残り、次の `"` で文字列が早く閉じてしまう。
      // その結果、攻撃者が settings.json に余計なトップレベルキー（例: env.NODE_OPTIONS）を
      // 注入できてしまう。修正後の走査処理は \uXXXX を 6 文字として消費するので、値は途中に
      // 文字どおりの `"` を含む 1 つの文字列のままになる。
      // 【補足】「パーサー間の解釈の食い違い（parser differential）」: 自前の前処理と JSON.parse で
      // 文字列の境界の解釈がずれると、見た目と違うキーが生まれる。NODE_OPTIONS を注入されると
      // CLI 起動時に任意コードを読み込ませることができるため、重大なセキュリティ問題になる。
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const jsonc = `{
  // attempted injection
  "API_KEY": "sk-abc\\u0022,\\n\\"INJECTED\\": \\"pwned",
}`;
      fs.writeFileSync(settingsPath, jsonc, 'utf-8');
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { K: 'v' },
      };

      await applyProviderInstallPlanToFile(plan);

      const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      // Value is preserved as a single string with the literal quote.
      // （値は文字どおりの引用符を含む 1 つの文字列として保たれている）
      expect(after.API_KEY).toBe('sk-abc",\n"INJECTED": "pwned');
      // No injected top-level key landed in the file.
      // （注入されたトップレベルキーはファイルに入っていない）
      expect(after.INJECTED).toBeUndefined();
      expect(after.env.K).toBe('v');
    });

    // 【補足】書き込みは一時ファイル（settings.json.<乱数>.tmp）に書いてから rename で置き換える
    // 原子的書き込み。成功後に一時ファイルが残っていないことを確認する。
    it('writes atomically — no .tmp residue on success', async () => {
      const plan: ProviderInstallPlan = {
        providerId: 'test',
        authType: AuthType.USE_OPENAI,
        env: { K: 'v' },
      };
      await applyProviderInstallPlanToFile(plan);
      const dir = path.dirname(settingsPath);
      const leftovers = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith('settings.json.') && f.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });

  // 【補足】clearPersistedAuth() は、VS Code の設定 qwen-code.apiKey が消されたとき
  // （WebViewProvider.ts の設定変更監視）に呼ばれ、settings.json から認証関連の情報だけを削除する。
  describe('clearPersistedAuth', () => {
    // 【補足】削除対象: 各プリセットプロバイダーの API キー、サブスクリプションプランのキー、
    // カスタムプロバイダーのキー（QWEN_CUSTOM_API_KEY_* の接頭辞）、選択中の認証方式、
    // 各プロバイダーのメタデータ。ユーザー自身が設定した無関係な環境変数（NODE_OPTIONS）は残す。
    it('wipes preset, custom, and subscription-plan env keys without touching unrelated env', () => {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      // Pre-populate a settings file representing a user who has used
      // multiple providers (so each preset's envKey is set) plus a
      // hand-set NODE_OPTIONS the clear must leave alone.
      //
      // 日本語
      // 複数のプロバイダーを使ったことのあるユーザー（各プリセットの envKey が設定済み）を想定した
      // 設定ファイルを用意する。手で設定した NODE_OPTIONS も含めておき、クリア処理がこれを
      // 残すことを確かめる。
      const initial = {
        env: {
          OPENAI_API_KEY: 'sk-openai',
          DEEPSEEK_API_KEY: 'sk-deepseek',
          MINIMAX_API_KEY: 'sk-minimax',
          ZAI_API_KEY: 'sk-zai',
          IDEALAB_API_KEY: 'sk-idealab',
          MODELSCOPE_API_KEY: 'sk-modelscope',
          OPENROUTER_API_KEY: 'sk-openrouter',
          BAILIAN_CODING_PLAN_API_KEY: 'sk-coding',
          BAILIAN_TOKEN_PLAN_API_KEY: 'sk-token',
          QWEN_CUSTOM_API_KEY_OPENAI_HTTPS_API_FOO_COM_ABC123DEF456:
            'sk-custom-1',
          QWEN_CUSTOM_API_KEY_ANTHROPIC_HTTPS_API_BAR_COM_DEAD0BEEF000:
            'sk-custom-2',
          NODE_OPTIONS: '--max-old-space-size=8192',
        },
        security: { auth: { selectedType: 'openai' } },
        providerMetadata: {
          'coding-plan': { version: '1' },
          deepseek: { version: '1' },
          openrouter: { version: '2' },
        },
      };
      fs.writeFileSync(settingsPath, JSON.stringify(initial, null, 2), 'utf-8');

      clearPersistedAuth();

      const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      // Every preset + subscription + OPENAI + every QWEN_CUSTOM_API_KEY_*
      // is gone; NODE_OPTIONS survives.
      // （プリセット・サブスクリプション・OPENAI・すべての QWEN_CUSTOM_API_KEY_* は消え、NODE_OPTIONS は残る）
      expect(after.env).toEqual({ NODE_OPTIONS: '--max-old-space-size=8192' });
      // selectedType is wiped.
      // （selectedType は消去される）
      expect(after.security?.auth?.selectedType).toBeUndefined();
      // providerMetadata is empty (or only holds keys that weren't ours).
      // （providerMetadata は空になる。残るとしても、このコードが管理していないキーだけ）
      expect(after.providerMetadata['coding-plan']).toBeUndefined();
      expect(after.providerMetadata['deepseek']).toBeUndefined();
      expect(after.providerMetadata['openrouter']).toBeUndefined();
    });

    it('is a no-op when no settings file exists', () => {
      // No settings file written — clear must not throw.
      // （設定ファイルを書いていない状態。クリア処理は例外を投げてはならない）
      expect(() => clearPersistedAuth()).not.toThrow();
    });
  });

  // 【補足】認証設定のロールバック機能。WebViewProvider.ts の対話型認証フローは、新しい認証情報を
  // 書き込む前にスナップショットを取り、その後の再接続でキーが拒否されたら restoreSettingsSnapshot() で
  // 書き込み前の状態に戻す（誤った API キーが残り、VS Code 再起動のたびに再試行され続けるのを防ぐ）。
  describe('snapshotSettingsForRollback / restoreSettingsSnapshot', () => {
    // 【補足】スナップショット → 上書き → 復元で、元の内容に完全に戻ることを確認する。
    it('round-trips: snapshot → mutate → restore brings the old state back', () => {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const original = {
        env: { OPENAI_API_KEY: 'sk-good' },
        security: { auth: { selectedType: 'openai' } },
      };
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(original, null, 2),
        'utf-8',
      );

      const snapshot = snapshotSettingsForRollback();
      expect(snapshot).not.toBeNull();

      // Simulate a bad-credential install writing over the file.
      // （誤った認証情報のインストールがファイルを上書きした状況を再現する）
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ env: { OPENAI_API_KEY: 'sk-bad' } }, null, 2),
        'utf-8',
      );

      restoreSettingsSnapshot(snapshot);

      const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      expect(after).toEqual(original);
    });

    // 【補足】ファイルが壊れていればスナップショットは null（取得不可）になり、null を渡した復元は
    // 何もしない（壊れたファイルもそのまま残る）。
    it('snapshot returns null on a malformed file and restore is then a no-op', () => {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, '{ "broken": [1, 2', 'utf-8');

      const snapshot = snapshotSettingsForRollback();
      expect(snapshot).toBeNull();

      // No-op restore must not throw and must not clobber the file.
      // （何もしない復元は、例外を投げてはならず、ファイルを上書きしてもならない）
      expect(() => restoreSettingsSnapshot(snapshot)).not.toThrow();
      expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{ "broken": [1, 2');
    });

    it('snapshot returns {} (not null) when no settings file exists', () => {
      // ENOENT → readSettings returns {}, so we get a valid empty snapshot
      // that restore can write (creating the file).
      //
      // 日本語
      // ENOENT（ファイルなし）の場合 readSettings は {} を返すので、有効な空のスナップショットが得られる。
      // 復元時にはそれを書き込める（ファイルが作成される）。
      // 【補足】null（取得不可）と {}（空の設定）を区別することで、「元々ファイルが無かった」状態にも戻せる。
      const snapshot = snapshotSettingsForRollback();
      expect(snapshot).toEqual({});
    });
  });
});
