// 【補足】このファイルの役割: packages/cli/src/serve/model-configuration.ts（settings.json の modelProviders を
// スコープ横断で列挙・特定・更新する関数群）の単体テスト。実際の一時ディレクトリに settings.json を書き、
// loadSettings() で読み込んだ LoadedSettings を使ってファイル入出力まで含めて検証する。
// 主な観点:
//   - 一覧（listModelConfigurations）が API キー・ヘッダー・URL 内の認証情報を漏らさないこと
//   - 同一ルート（authType + modelId + baseUrl）が複数ある曖昧なケースでは選択・編集を提供しないこと
//   - コンテキストウィンドウ更新（updateModelContextWindow）が対象の 1 フィールドだけを正しいスコープに書くこと
//   - System 設定 / SystemDefaults / 未信頼ワークスペースのスコープ優先順位を守ること
// テスト対象の主な呼び出し元: packages/cli/src/serve/routes/workspace-models.ts、run-qwen-serve.ts。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ModelsConfig } from '@qwen-code/qwen-code-core';
import { loadSettings } from '../config/settings.js';
import {
  getModelConfigurationKey,
  findModelConfiguration,
  findModelConfigurationForDeletion,
  listModelConfigurations,
  updateModelContextWindow,
} from './model-configuration.js';

// 【補足】temp はユーザー設定ディレクトリ（QWEN_HOME）兼ワークスペースのルート。
// そのためユーザー設定は temp/settings.json、ワークスペース設定は temp/.qwen/settings.json になる。
// models はユーザー設定に置く既定のモデル定義で、秘密値（apiKey, customHeaders）を意図的に含めている。
let temp: string;
let previousHome: string | undefined;
const models = [
  {
    id: 'shared',
    baseUrl: 'https://one.example/v1',
    envKey: 'ONE',
    apiKey: 'secret-one',
    generationConfig: {
      contextWindowSize: 8192,
      samplingParams: { max_tokens: 4000 },
      customHeaders: { 'X-Secret': 'private' },
    },
  },
  {
    id: 'shared',
    baseUrl: 'https://two.example/v1',
    envKey: 'TWO',
    voiceOnly: true,
  },
  {
    id: 'image-01',
    baseUrl: 'https://images.example/v1',
    envKey: 'IMAGE',
    imageOnly: true,
  },
];
// 【補足】設定を読み込むヘルパー。trusted=false なら未信頼ワークスペースとしてワークスペース設定を読まない。
// skipLoadEnvironment で .env の読み込みを止め、実行環境の影響を排除する。
function load(trusted = true) {
  return loadSettings(temp, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !trusted,
    workspaceTrusted: trusted,
  });
}
// 【補足】ユーザー設定ファイルの現在内容を読み戻すヘルパー（書き込み結果の検証用）。
function read() {
  return JSON.parse(fs.readFileSync(path.join(temp, 'settings.json'), 'utf8'));
}
// 【補足】テストごとに一時ディレクトリを作り、QWEN_HOME をそこへ向けて既定のユーザー設定を書き込む。
// afterEach で QWEN_HOME を元に戻し、ディレクトリを削除する。
beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-config-'));
  previousHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = temp;
  fs.writeFileSync(
    path.join(temp, 'settings.json'),
    JSON.stringify({
      modelProviders: { openai: models },
      env: { ONE: 'env-secret' },
    }),
  );
});
afterEach(() => {
  if (previousHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousHome;
  fs.rmSync(temp, { recursive: true, force: true });
});
describe('persisted model configuration', () => {
  // 【補足】同じモデル ID・baseUrl でも wireApi（chat-completions / responses）が違えば別ルートとして扱い、
  // 異なる key を割り当て、削除対象の特定でも responses 側（openai-responses）だけを選べることを検証。
  it('edits only the requested API when both routes share a model and URL', () => {
    const chat = {
      id: 'same',
      baseUrl: 'https://one.example/v1',
      envKey: 'ONE',
    };
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [chat, { ...chat, wireApi: 'responses' }],
        },
      }),
    );
    const loaded = load();
    const configs = listModelConfigurations(loaded);
    expect(configs).toHaveLength(2);
    expect(configs[0]!.key).not.toBe(configs[1]!.key);
    const responses = findModelConfigurationForDeletion(loaded, {
      authType: 'openai-responses',
      modelId: 'same',
      baseUrl: chat.baseUrl,
    });
    expect(responses).toMatchObject({ authType: 'openai-responses', index: 1 });
    if (!responses || responses === 'ambiguous')
      throw new Error('missing response route');
    expect(findModelConfiguration(loaded, responses.key)?.model.wireApi).toBe(
      'responses',
    );
  });

  // 【補足】保存されたコンテキストウィンドウが正の整数でない（0・負数・文字列・小数）場合、
  // 一覧の応答（wire）に contextWindowSize を含めないことを検証。
  it.each([0, -1, '128000', 1.5])(
    'omits invalid stored context window %s from the wire',
    (size) => {
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              { id: 'custom', generationConfig: { contextWindowSize: size } },
            ],
          },
        }),
      );
      expect(
        listModelConfigurations(load())[0]?.contextWindowSize,
      ).toBeUndefined();
    },
  );

  // 【補足】画像モデルの選択肢（imageModel）を出さないケースを検証:
  //   - openai と gateway（providerProtocol で openai に解決）に同じモデルがある → ルートが曖昧
  //   - fastOnly / voiceOnly、envKey が無い・空白・文字列でない
  // また数値の envKey は応答に含めず、曖昧な 'image' には advisorModel も付けないことを確認する。
  it('does not offer ambiguous routes or fast/voice-only entries as image choices', () => {
    const image = {
      id: 'image',
      baseUrl: 'https://media.example/v1',
      supportsImageGeneration: true,
      envKey: 'IMAGE_KEY',
    };
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        providerProtocol: { gateway: 'openai' },
        modelProviders: {
          openai: [
            image,
            { ...image, id: 'fast', fastOnly: true },
            { ...image, id: 'voice', voiceOnly: true },
            { ...image, id: 'no-key', envKey: undefined },
            { ...image, id: 'blank-key', envKey: ' ' },
            { ...image, id: 'numeric-key', envKey: 5 },
          ],
          gateway: [image],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs).toHaveLength(7);
    expect(
      configs.find((config) => config.modelId === 'numeric-key')?.envKey,
    ).toBeUndefined();
    expect(configs.every((config) => config.imageModel === undefined)).toBe(
      true,
    );
    expect(
      configs
        .filter((config) => config.modelId === 'image')
        .every((config) => config.advisorModel === undefined),
    ).toBe(true);
  });
  // 【補足】不正なプロバイダー定義（配列でない / null 要素）があっても、隣の正常なモデル（gemini）は
  // 一覧・編集でき、更新時に不正な定義はそのまま書き戻される（勝手に消さない）ことを検証。
  it.each([{ openai: 'gpt-4o' }, { openai: [null] }])(
    'keeps valid models readable and editable beside malformed providers ($openai)',
    ({ openai }) => {
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          modelProviders: { openai, gemini: [{ id: 'g' }] },
        }),
      );
      const configs = listModelConfigurations(load());
      expect(
        configs.map(({ authType, modelId }) => ({ authType, modelId })),
      ).toEqual([{ authType: 'gemini', modelId: 'g' }]);
      expect(updateModelContextWindow(load(), configs[0]!.key, 32768)).toBe(
        'user',
      );
      expect(read().modelProviders).toEqual({
        openai,
        gemini: [{ id: 'g', generationConfig: { contextWindowSize: 32768 } }],
      });
    },
  );

  // 【補足】既定のモデル 3 件を一覧化し、purpose（voice / image）とコンテキストウィンドウを正しく投影しつつ、
  // apiKey・env の値・customHeaders などの秘密情報を応答に含めないことを検証。
  it('projects service models and explicit windows without credentials', () => {
    const configs = listModelConfigurations(load());
    expect(configs).toHaveLength(3);
    expect(configs[0]?.contextWindowSize).toBe(8192);
    expect(configs[1]).toMatchObject({
      purpose: 'voice',
      contextWindowSize: undefined,
    });
    expect(configs[2]).toMatchObject({
      purpose: 'image',
      imageModel: 'openai:image-01\0https://images.example/v1',
    });
    expect(JSON.stringify(configs)).not.toMatch(
      /secret-one|env-secret|X-Secret|private/,
    );
  });
  // 【補足】baseUrl にユーザー名・パスワード・クエリ・フラグメントが含まれる場合、公開用 URL からそれらを除去し、
  // 画像モデルとしても選択可能にしない（imageModel なし）ことを検証。
  it('does not expose credential-bearing URL query or fragment values', () => {
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            {
              id: 'image',
              baseUrl:
                'https://user:password@api.example/v1?api_key=secret#private',
              imageOnly: true,
              envKey: 'IMAGE',
            },
          ],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs[0]?.baseUrl).toBe('https://api.example/v1');
    expect(configs[0]?.imageModel).toBeUndefined();
    expect(JSON.stringify(configs)).not.toMatch(
      /password|api_key|secret|private/,
    );
  });
  // 【補足】System 設定（QWEN_CODE_SYSTEM_SETTINGS_PATH）はユーザー設定より優先されるため、同名プロバイダー
  // openai は読み取り専用の System 側が採用され、編集対象が 0 件になる。一方 SystemDefaults
  // （QWEN_CODE_SYSTEM_DEFAULTS_PATH）はユーザー設定より低優先なので、ユーザー側の 3 件が編集可能のまま。
  // vi.stubEnv() で環境変数を一時的に差し替え、finally で必ず元に戻す。
  it.each([
    ['QWEN_CODE_SYSTEM_SETTINGS_PATH', false],
    ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', true],
  ] as const)(
    'only edits user entries when not overridden by %s',
    (variable, editable) => {
      const filename = path.join(temp, 'system-models.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({
          $version: 4,
          modelProviders: {
            openai: [
              { ...models[0], generationConfig: { contextWindowSize: 65536 } },
            ],
          },
        }),
      );
      vi.stubEnv(variable, filename);
      try {
        const loaded = load();
        expect(
          loaded.merged.modelProviders?.['openai']?.[0]?.generationConfig
            ?.contextWindowSize,
        ).toBe(editable ? 8192 : 65536);
        expect(listModelConfigurations(loaded)).toHaveLength(editable ? 3 : 0);
        expect(
          Boolean(
            getModelConfigurationKey(
              loaded,
              'openai',
              'shared',
              models[0]!.baseUrl,
            ),
          ),
        ).toBe(editable);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】書き込み可能なユーザー設定の別名プロバイダー（gateway → openai）と、読み取り専用スコープの
  // 同一ルートのモデルが並存する場合、それらを同一視して編集・選択させないことを検証。
  //   - core の ModelsConfig では 1 件にまとまり、読み取り専用側の値（32768）が実効値になる
  //   - 一覧ではルートが曖昧なため canEditContextWindow=false、advisorModel / imageModel なし
  //   - 更新は何も書かず undefined、削除対象の特定は 'ambiguous'
  it.each([
    ['QWEN_CODE_SYSTEM_SETTINGS_PATH', 'openai'],
    ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'managed'],
  ] as const)(
    'does not pair a writable alias with a read-only route from %s',
    (variable, provider) => {
      const model = { ...models[0], supportsImageGeneration: true };
      fs.writeFileSync(
        path.join(temp, 'settings.json'),
        JSON.stringify({
          providerProtocol: { gateway: 'openai', managed: 'openai' },
          modelProviders: { openai: [], gateway: [model] },
        }),
      );
      const filename = path.join(temp, 'system-models.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({
          $version: 4,
          modelProviders: {
            [provider]: [
              { ...model, generationConfig: { contextWindowSize: 32768 } },
            ],
          },
        }),
      );
      vi.stubEnv(variable, filename);
      try {
        const loaded = load();
        const registry = new ModelsConfig({
          modelProvidersConfig: loaded.merged.modelProviders,
          providerProtocolConfig: loaded.merged.providerProtocol,
        });
        const configured = registry
          .getAllConfiguredModels()
          .filter((entry) => entry.id === model.id);
        expect(configured).toHaveLength(1);
        expect(configured[0]?.contextWindowSize).toBe(32768);
        expect(
          getModelConfigurationKey(loaded, 'openai', model.id, model.baseUrl),
        ).toBeUndefined();
        const configs = listModelConfigurations(loaded);
        expect(configs).toHaveLength(1);
        expect(configs[0]?.contextWindowSize).toBe(8192);
        expect(configs[0]?.advisorModel).toBeUndefined();
        expect(configs[0]?.imageModel).toBeUndefined();
        expect(configs[0]?.canEditContextWindow).toBe(false);
        const before = fs.readFileSync(
          path.join(temp, 'settings.json'),
          'utf8',
        );
        expect(
          updateModelContextWindow(loaded, configs[0]!.key, 65536),
        ).toBeUndefined();
        expect(fs.readFileSync(path.join(temp, 'settings.json'), 'utf8')).toBe(
          before,
        );
        expect(findModelConfiguration(loaded, configs[0]!.key)?.provider).toBe(
          'gateway',
        );
        expect(
          findModelConfigurationForDeletion(loaded, {
            authType: 'openai',
            modelId: model.id,
            baseUrl: model.baseUrl,
          }),
        ).toBe('ambiguous');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】ワークスペース設定に openai プロバイダーが無い場合、ユーザー設定から継承した openai のモデルを
  // 編集すると、ユーザー設定（継承元のスコープ）に書き込まれ、ワークスペース設定ファイルは変わらないことを検証。
  it.each([{}, { gemini: [{ id: 'gem' }] }])(
    'edits inherited provider buckets in their own scope (%j)',
    (workspaceProviders) => {
      fs.mkdirSync(path.join(temp, '.qwen'));
      const filename = path.join(temp, '.qwen/settings.json');
      fs.writeFileSync(
        filename,
        JSON.stringify({ modelProviders: workspaceProviders }),
      );
      load();
      const before = fs.readFileSync(filename, 'utf8');
      const configs = listModelConfigurations(load());
      const key = getModelConfigurationKey(
        load(),
        'openai',
        'shared',
        models[0]!.baseUrl,
      );
      expect(key).toBe(
        configs.find((model) => model.baseUrl === models[0]!.baseUrl)?.key,
      );
      expect(key).toBeDefined();
      expect(updateModelContextWindow(load(), key!, 65536)).toBe('user');
      expect(
        read().modelProviders.openai[0].generationConfig.contextWindowSize,
      ).toBe(65536);
      expect(fs.readFileSync(filename, 'utf8')).toBe(before);
    },
  );

  // 【補足】設定内の環境変数プレースホルダー（${VAR} / $VAR）を、更新時に展開済みの値で上書きしないことを検証。
  // updateModelContextWindow() がマージ前の originalSettings を基に書き戻すため、秘密値がファイルに漏れない。
  it.each(['user', 'workspace'])(
    'preserves raw environment placeholders when editing %s settings',
    (scope) => {
      process.env['MODEL_CONFIG_TEST_SECRET'] = 'resolved-test-secret';
      const filename =
        scope === 'user'
          ? path.join(temp, 'settings.json')
          : path.join(temp, '.qwen/settings.json');
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      const model = {
        id: 'private',
        apiKey: '${MODEL_CONFIG_TEST_SECRET}',
        generationConfig: {
          customHeaders: { Authorization: '$MODEL_CONFIG_TEST_SECRET' },
        },
      };
      fs.writeFileSync(
        filename,
        JSON.stringify({
          modelProviders: { openai: [model, { ...model, id: 'sibling' }] },
        }),
      );
      try {
        const key = listModelConfigurations(load())[0]!.key;
        expect(updateModelContextWindow(load(), key, 65536)).toBe(scope);
        const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
        expect(saved.modelProviders.openai).toEqual([
          {
            ...model,
            generationConfig: {
              ...model.generationConfig,
              contextWindowSize: 65536,
            },
          },
          { ...model, id: 'sibling' },
        ]);
        expect(JSON.stringify(saved)).not.toContain('resolved-test-secret');
      } finally {
        delete process.env['MODEL_CONFIG_TEST_SECRET'];
      }
    },
  );

  // 【補足】advisorModel（`authType:modelId\0baseUrl` 形式の選択値）は会話用モデルにだけ付き、
  // vision / voice / image / fast 専用モデルには付かないことを検証。http の画像モデルは imageModel にもならない（https 必須）。
  it('offers exact advisor routes while excluding service and vision-only roles', () => {
    fs.writeFileSync(
      path.join(temp, 'settings.json'),
      JSON.stringify({
        modelProviders: {
          openai: [
            { id: 'implicit' },
            { id: 'explicit', baseUrl: 'https://chat.example/v1' },
            { id: 'vision', visionOnly: true },
            { id: 'voice', voiceOnly: true },
            {
              id: 'image',
              imageOnly: true,
              baseUrl: 'http://image.example/v1',
              envKey: 'IMAGE',
            },
            { id: 'fast', fastOnly: true },
          ],
        },
      }),
    );
    const configs = listModelConfigurations(load());
    expect(configs.map((model) => model.advisorModel)).toEqual([
      'openai:implicit\0',
      'openai:explicit\0https://chat.example/v1',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      configs.find((model) => model.modelId === 'image')?.imageModel,
    ).toBeUndefined();
  });

  // 【補足】更新は対象モデルの contextWindowSize だけを変え、他のモデル・他の設定（env）・
  // 他の generationConfig フィールドを保つことを検証。null を渡すとそのフィールドだけが削除される。
  it('edits the exact endpoint and resets only the window field', () => {
    const key = listModelConfigurations(load())[0]!.key;
    expect(updateModelContextWindow(load(), key, 65536)).toBe('user');
    expect(read().modelProviders.openai[0]).toEqual({
      ...models[0],
      generationConfig: {
        ...models[0]!.generationConfig,
        contextWindowSize: 65536,
      },
    });
    expect(read().modelProviders.openai.slice(1)).toEqual(models.slice(1));
    expect(read().env).toEqual({ ONE: 'env-secret' });
    updateModelContextWindow(load(), key, null);
    expect(read().modelProviders.openai[0].generationConfig).toEqual({
      samplingParams: { max_tokens: 4000 },
      customHeaders: { 'X-Secret': 'private' },
    });
  });
  // 【補足】古い key（ワークスペース設定が openai を上書きした後のユーザー側の key）と、
  // 同一内容が重複して同じ key を持つモデルは、どちらも更新を拒否し（undefined）ファイルを書き換えないことを検証。
  it('rejects stale scope and duplicate identities without writes', () => {
    const key = listModelConfigurations(load())[0]!.key;
    fs.mkdirSync(path.join(temp, '.qwen'));
    const filename = path.join(temp, '.qwen/settings.json');
    fs.writeFileSync(
      filename,
      JSON.stringify({ modelProviders: { openai: [models[0], models[0]] } }),
    );
    load();
    const before = fs.readFileSync(filename, 'utf8');
    expect(updateModelContextWindow(load(), key, 1)).toBeUndefined();
    const duplicatedKey = listModelConfigurations(load())[0]!.key;
    expect(updateModelContextWindow(load(), duplicatedKey, 1)).toBeUndefined();
    expect(fs.readFileSync(filename, 'utf8')).toBe(before);
  });
  // 【補足】未信頼ワークスペースの設定のモデルは一覧に出ないこと、および assertGenerationOpen コールバックが
  // 例外を投げた（ワークスペース世代が閉じた）場合は書き込みを行わず例外を伝播することを検証。
  it('does not load untrusted workspace providers or write after generation closes', () => {
    fs.mkdirSync(path.join(temp, '.qwen'));
    fs.writeFileSync(
      path.join(temp, '.qwen/settings.json'),
      JSON.stringify({ modelProviders: { openai: [{ id: 'untrusted' }] } }),
    );
    const configs = listModelConfigurations(load(false));
    expect(configs.map((model) => model.modelId)).not.toContain('untrusted');
    const before = read();
    expect(() =>
      updateModelContextWindow(load(false), configs[0]!.key, 10, () => {
        throw new Error('closed');
      }),
    ).toThrow('closed');
    expect(read()).toEqual(before);
  });
});
