import { describe, expect, it } from 'vitest';
import {
  buildAuthProviderCatalog,
  parseAuthProviderInstallRequest,
} from './auth-provider-helpers.js';

// 【補足】このファイルの役割: ./auth-provider-helpers.ts の 2 つの関数の単体テスト。
//   - parseAuthProviderInstallRequest(): POST /workspace/auth/provider のボディ検証・正規化
//     （packages/cli/src/serve/routes/workspace-auth.ts から呼ばれる）
//   - buildAuthProviderCatalog(): Web UI 等に返す「認証プロバイダーカタログ」の組み立て
// 戻り値は `{ ok: true, value }` / `{ ok: false, code, error }` の判別可能ユニオン
// （Java の Result 型に相当）なので、toMatchObject() で ok と主要フィールドだけを部分一致で確認する。
// 【補足】このファイルにはライセンスヘッダーが無い（他のテストファイルと異なる）。

// 【補足】正常系の基準となるリクエスト。カスタムの OpenAI 互換プロバイダーに、ASR（音声認識）
// モデル qwen3-asr-flash を登録する想定。各テストはスプレッド構文 `{ ...request, ... }` で
// 一部のフィールドだけ上書きして異常系を作る。apiKey はテスト用のダミー値。
const request = {
  providerId: 'custom-openai-compatible',
  protocol: 'openai',
  baseUrl: 'https://media.example/v1',
  apiKey: 'test-only',
  modelIds: ['qwen3-asr-flash'],
};
// 【補足】advancedConfig.purpose（voice = 音声文字起こし / image = 画像生成）の検証。
// purpose はカスタムプロバイダー専用の「用途指定」で、用途ごとに必要な前提条件が異なる。
describe('custom service model purpose', () => {
  // 【補足】voice は OpenAI Chat Completions 形式でしか動かないため、wireApi='responses'
  // （OpenAI Responses API）は設定を保存する前に invalid_voice_model で拒否される。
  // 同じ条件で chat-completions なら受理されることも対で確認する。
  it('rejects Responses voice before installation', () => {
    expect(
      parseAuthProviderInstallRequest({
        ...request,
        wireApi: 'responses',
        advancedConfig: { purpose: 'voice' },
      }),
    ).toMatchObject({
      ok: false,
      code: 'invalid_voice_model',
      error: expect.stringContaining('Chat Completions'),
    });
    expect(
      parseAuthProviderInstallRequest({
        ...request,
        wireApi: 'chat-completions',
        advancedConfig: { purpose: 'voice' },
      }),
    ).toMatchObject({ ok: true });
  });

  // 【補足】protocol 未指定は `protocol ?? 'openai'` により OpenAI 扱いになり、voice でも受理される。
  it('defaults an omitted voice protocol to OpenAI', () => {
    expect(
      parseAuthProviderInstallRequest({
        ...request,
        protocol: undefined,
        advancedConfig: { purpose: 'voice' },
      }),
    ).toMatchObject({ ok: true });
  });
  // 【補足】it.each は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // `%s` にはテスト名で要素が埋め込まれる。受理された purpose が正規化後の advancedConfig に残ることを確認する。
  it.each(['voice', 'image'])(
    'accepts %s and preserves it in the setup inputs',
    (purpose) => {
      expect(
        parseAuthProviderInstallRequest({
          ...request,
          advancedConfig: { purpose },
        }),
      ).toMatchObject({ ok: true, value: { advancedConfig: { purpose } } });
    },
  );
  // 【補足】拒否されるべき組み合わせの一覧（`%j` は要素を JSON でテスト名に埋め込む）:
  //   - image でモデル ID が空 / 未指定
  //   - 未知の purpose（'unknown'）
  //   - カスタム以外のプロバイダー（minimax）に purpose を付けた
  //   - voice なのに protocol が anthropic
  //   - voice なのに ASR 非対応のモデル（chat-model）
  //   - voice なのに baseUrl 無し
  //   - image の baseUrl にクエリ（?key=secret）やフラグメント（#secret）がある
  //     （秘密情報が URL に紛れ込むのを防ぐ意図【推測】）
  //   - image の baseUrl が http（HTTPS 必須）
  it.each([
    { modelIds: [], advancedConfig: { purpose: 'image' } },
    { modelIds: undefined, advancedConfig: { purpose: 'image' } },
    { advancedConfig: { purpose: 'unknown' } },
    { providerId: 'minimax', advancedConfig: { purpose: 'image' } },
    { protocol: 'anthropic', advancedConfig: { purpose: 'voice' } },
    { modelIds: ['chat-model'], advancedConfig: { purpose: 'voice' } },
    { baseUrl: undefined, advancedConfig: { purpose: 'voice' } },
    {
      baseUrl: 'https://media.example/v1?key=secret',
      advancedConfig: { purpose: 'image' },
    },
    {
      baseUrl: 'https://media.example/v1#secret',
      advancedConfig: { purpose: 'image' },
    },
    {
      baseUrl: 'http://media.example/v1',
      advancedConfig: { purpose: 'image' },
    },
  ])('rejects unsupported purpose configuration: %j', (override) => {
    expect(
      parseAuthProviderInstallRequest({ ...request, ...override }),
    ).toMatchObject({ ok: false });
  });
});

// 【補足】advancedConfig.replaceExisting（既存設定を置き換えるフラグ）は「厳密に boolean の true」の
// ときだけ正規化後に残り、'true' や 1 のような truthy な値は黙って捨てられることを確認する。
// 一緒に渡した contextWindowSize は常に保持される。誤って既存設定を上書きしない安全側の設計。
describe('advanced form replacement', () => {
  it.each([true, false, 'true', 1, null, undefined])(
    'requires an explicit true boolean for %j',
    (replaceExisting) => {
      const parsed = parseAuthProviderInstallRequest({
        ...request,
        advancedConfig: { replaceExisting, contextWindowSize: 32768 },
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error('Request rejected');
      expect(parsed.value.advancedConfig).toEqual({
        ...(replaceExisting === true ? { replaceExisting: true } : {}),
        contextWindowSize: 32768,
      });
    },
  );
});

// 【補足】カタログのグループ順（qwencloud → alibaba → third-party → custom）と、各グループに
// 属するプロバイダー ID の並びを固定（pin）する。プロバイダー定義の uiGroup が変わると UI の表示が
// 変わるため、意図しない変更をこのテストで検知する。
describe('buildAuthProviderCatalog', () => {
  it('lists QwenCloud first and pins every group membership', () => {
    const catalog = buildAuthProviderCatalog('/tmp/workspace');
    expect(catalog.workspaceCwd).toBe('/tmp/workspace');
    expect(catalog.groups[0]).toMatchObject({
      id: 'qwencloud',
      label: 'QwenCloud',
      providerIds: ['qwencloud-token-plan', 'qwencloud-standard'],
    });
    expect(catalog.groups.map((group) => group.id)).toEqual([
      'qwencloud',
      'alibaba',
      'third-party',
      'custom',
    ]);
    expect(catalog.groups[1]).toMatchObject({
      id: 'alibaba',
      providerIds: ['coding-plan', 'token-plan', 'alibabaStandard'],
    });
    expect(catalog.groups[2]).toMatchObject({
      id: 'third-party',
      providerIds: [
        'deepseek',
        'grok',
        'minimax',
        'zai',
        'moonshot',
        'idealab',
        'modelscope',
        'openrouter',
        'requesty',
      ],
    });
    expect(catalog.groups[3]).toMatchObject({
      id: 'custom',
      providerIds: ['custom-openai-compatible'],
    });
  });
});
