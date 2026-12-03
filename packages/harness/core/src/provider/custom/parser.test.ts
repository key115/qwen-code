/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseCustomProviderSettings } from './parser.js';

// 【補足】このファイルの役割: parser.ts の parseCustomProviderSettings() のテスト。
// この関数は settings.json のカスタムプロバイダー設定（{ プロバイダーID: { baseUrl, apiKey, model, models, ... } }）
// を検証・正規化し、{ providers: 実行時オブジェクトの配列, issues: 設定エラーの配列 } を返す。
// registry.ts の CustomProviderRegistry.replace() などから呼ばれ、結果がモデル選択や接続先の決定に使われる。
// 問題のあるプロバイダーは providers に入らず（＝無視され）、理由が issues に溜まる（例外は投げない）。
// 主な検証観点:
//   - タイムアウトやコンテキストウィンドウ等の既定値
//   - type（プロバイダー種別: openai-compatible / alibaba）と protocol（通信方式: openai / openai-responses / anthropic）
//     から adapter（実際に使う変換処理）と authType（認証ヘッダー方式）が決まること
//   - Alibaba（DashScope）向けの組み込みモデル定義とその部分上書き
//   - 思考（thinking）能力の構造化設定の正規化と、廃止済み設定の拒否
//   - 秘密情報（API キーや URL 中のパスワード）をエラーメッセージに漏らさないこと

describe('parseCustomProviderSettings', () => {
  // 【補足】firstPayloadTimeoutMs（リクエスト送信から最初の応答データが届くまでの待ち時間上限）の既定値が
  // どのプロバイダー種別でも 180 秒であることを確認する。思考モデルは最初の出力まで時間がかかるため長めにしている【推測】。
  it.each([undefined, 'openai-compatible', 'alibaba', 'aliyun-bailian'])(
    'defaults the first payload timeout to 180 seconds for provider type %s',
    (type) => {
      const result = parseCustomProviderSettings({
        gateway: {
          ...(type === undefined ? {} : { type }),
          baseUrl: 'https://models.example/v1',
          apiKey: 'test-key',
          model: 'test-model',
        },
      });

      expect(result.issues).toEqual([]);
      expect(result.providers[0]?.timeouts.firstPayloadTimeoutMs).toBe(180_000);
    },
  );

  // 【補足】明示指定したタイムアウトは既定値で上書きされず、そのまま使われること。
  it.each([
    { type: 'openai-compatible', firstPayloadTimeoutMs: 60_000 },
    { type: 'alibaba', firstPayloadTimeoutMs: 200_000 },
  ])('preserves the explicit first payload timeout %j', (setting) => {
    const result = parseCustomProviderSettings({
      gateway: {
        ...setting,
        baseUrl: 'https://models.example/v1',
        apiKey: 'test-key',
        model: 'test-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.timeouts.firstPayloadTimeoutMs).toBe(
      setting.firstPayloadTimeoutMs,
    );
  });

  // 【補足】contextWindow（コンテキストウィンドウ = 1 回に扱える最大トークン数）を宣言していないモデルは
  // 推定値 128000 を使い contextWindowEstimated: true を付ける。宣言済みならその値を使い、推定フラグは付かない。
  // 推定かどうかの区別は、コンテキスト圧縮などのトークン管理で「確かな値か」を判断するのに使われる【推測】。
  it('uses an estimated budget only when capacity is undeclared', () => {
    const result = parseCustomProviderSettings({ gateway: {
      baseUrl: 'https://gateway.example/v1', apiKey: '',
      models: [{ model: 'unknown' }, { model: 'declared', contextWindow: 256000 }],
    } });
    expect(result.issues).toEqual([]);
    expect(result.providers[0].models.get('unknown')).toMatchObject({ contextWindow: 128000, contextWindowEstimated: true });
    expect(result.providers[0].models.get('declared')?.contextWindow).toBe(256000);
    expect(result.providers[0].models.get('declared')?.contextWindowEstimated).toBeUndefined();
  });

  // 【補足】ローカル LLM（例: Ollama の localhost:11434）のように認証不要なエンドポイントでは、
  // apiKey: '' を明示すれば有効な設定として受け付けること。
  it('accepts an explicit empty API key for an unauthenticated endpoint', () => {
    const result = parseCustomProviderSettings({
      local: {
        baseUrl: 'http://localhost:11434/v1',
        apiKey: '',
        model: 'local-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      providerId: 'local',
      apiKey: '',
      defaultModel: 'local-model',
    });
  });

  // 【補足】'qwen-subscription' や 'qoder' は組み込み（公式アカウント）プロバイダー用の予約 ID なので、
  // カスタムプロバイダーの ID としては使えないこと（モデルキーの衝突やなりすましを防ぐ）。
  it('reserves the Qwen account provider id', () => {
    const result = parseCustomProviderSettings({
      'qwen-subscription': {
        baseUrl: 'https://api.qwen.ai/compatible-mode/v1',
        apiKey: 'placeholder',
        models: [{ model: 'qwen3.8-max' }],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues[0]?.message).toContain(
      'must not be qoder or qwen-subscription',
    );
  });

  // 【補足】Alibaba 種別では空の apiKey は許されず、apiKey フィールドの issue になること。
  it('continues to require an API key for Alibaba providers', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: '',
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual({
      providerId: 'alibaba',
      field: 'apiKey',
      message: 'apiKey is required and must resolve from the environment',
    });
  });

  // 【補足】Alibaba 種別で model / models を省略すると、組み込みモデル（qwen3.8-max）が既定モデルになること。
  // 用途別ルーティング（routing: 小さいモデルを要約用に使う等）は暗黙には設定されず空のまま。
  // generationDefaults（温度などの生成パラメーター既定値）や廃止済みの image も付かない。
  it('uses the built-in Alibaba models without implicit size routing', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers).toHaveLength(1);
    const provider = result.providers[0];
    expect(provider.defaultModel).toBe('qwen3.8-max');
    expect(provider.routing).toEqual({});
    expect([...provider.models.keys()]).toEqual(['qwen3.8-max']);
    expect(provider.models.get('qwen3.8-max')).toMatchObject({
      capabilities: {
        vision: true,
        thinking: {
          modes: ['enabled'],
          requiresBudgetForEnabled: false,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      },
    });
    expect(provider.models.get('qwen3.8-max')).not.toHaveProperty(
      'generationDefaults',
    );
    expect(provider.timeouts.firstPayloadTimeoutMs).toBe(180_000);
    expect(provider).not.toHaveProperty('image');
  });

  // 【補足】models に定義の無いモデル名（qwen-plus）を model に指定しても受け付け、
  // 既定のメタデータ（200K コンテキスト、出力 32K など）で「暗黙モデル（implicit: true）」を生成すること。
  // 組み込みの qwen3.8-max の定義はそれで置き換えられず残る。
  it('accepts an Alibaba default model without a models metadata entry', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
        model: 'qwen-plus',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.defaultModel).toBe('qwen-plus');
    expect(result.providers[0]?.models.get('qwen-plus')).toMatchObject({
      modelId: 'qwen-plus',
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      implicit: true,
      capabilities: {
        tools: true,
        vision: false,
        thinking: {
          modes: ['enabled'],
          requiresBudgetForEnabled: false,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      },
      maxTokensField: 'max_tokens',
    });
    // Built-in metadata remains available and is not replaced by the fallback.
    // （訳）組み込みメタデータは引き続き利用でき、フォールバック（暗黙モデル）で置き換えられない。
    const builtin = result.providers[0]?.models.get('qwen3.8-max');
    expect(builtin).toMatchObject({
      capabilities: { vision: true },
    });
    expect(builtin).not.toHaveProperty('implicit');
  });

  // 【補足】廃止された providers[...].image 設定は、値が空オブジェクトでも null でも存在するだけで拒否し、
  // tools.imageGen への移行を案内すること（古い設定が黙って無視されるのを防ぐ）。
  it.each([
    {},
    null,
    {
      type: 'alibaba',
      baseUrl: 'https://dashscope.aliyuncs.com',
      apiKey: 'image-secret-value',
    },
  ])('rejects removed provider image configuration %j', (image) => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'chat-secret-value',
        image,
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toEqual([
      {
        providerId: 'alibaba',
        field: 'image',
        message:
          'providers[provider].image has been removed; use tools.imageGen',
      },
    ]);
  });

  // 【補足】Alibaba 向けの挙動はプロバイダー ID ではなく type: 'alibaba' で決まること（ID は 'alibaba-prod' のように自由）。
  it('selects Alibaba behavior by type independently of provider id', () => {
    const result = parseCustomProviderSettings({
      'alibaba-prod': {
        type: 'alibaba',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    const provider = result.providers[0];
    expect(provider.providerId).toBe('alibaba-prod');
    expect(provider.type).toBe('alibaba');
    expect(provider.adapter).toBe('alibaba');
    expect(provider.defaultModel).toBe('qwen3.8-max');
    expect([...provider.models.keys()]).toEqual(['qwen3.8-max']);
    expect(provider.models.get('qwen3.8-max')).not.toHaveProperty(
      'generationDefaults',
    );
    expect(provider.timeouts.firstPayloadTimeoutMs).toBe(180_000);
  });

  // 【補足】旧名の type 'aliyun-bailian'（阿里雲百煉）は互換のため 'alibaba' に正規化されること。
  it('normalizes the aliyun-bailian compatibility type to Alibaba', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        type: 'aliyun-bailian',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      providerId: 'gateway',
      type: 'alibaba',
      adapter: 'alibaba',
      defaultModel: 'qwen3.8-max',
    });
  });

  // 【補足】type を書いていなくても、旧来のプロバイダー ID 'aliyun-bailian' なら Alibaba 種別と推定すること（後方互換）。
  it('infers Alibaba behavior for the legacy aliyun-bailian provider id', () => {
    const result = parseCustomProviderSettings({
      'aliyun-bailian': {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      providerId: 'aliyun-bailian',
      type: 'alibaba',
      adapter: 'alibaba',
      defaultModel: 'qwen3.8-max',
    });
  });

  // 【補足】認証方式の既定は bearer（Authorization: Bearer <key> ヘッダー）。
  it('defaults to bearer authentication for Alibaba providers', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        type: 'alibaba',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.authType).toBe('bearer');
  });

  // 【補足】authType: 'api-key'（x-api-key ヘッダーでキーを送る方式）を明示すればそれに従うこと。
  it('honors explicit api-key authentication for Alibaba providers', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        type: 'alibaba',
        authType: 'api-key',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.authType).toBe('api-key');
  });

  // 【補足】未知の type は type フィールドの issue としてプロバイダーごと拒否すること。
  it('rejects unsupported provider types', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        type: 'unsupported',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        providerId: 'gateway',
        field: 'type',
      }),
    );
  });

  // 【補足】protocol: 'anthropic' なら Anthropic Messages API 互換のアダプターを使い、
  // anthropic 固有設定の既定値（anthropic-version ヘッダー '2023-06-01'、beta なし、プロンプトキャッシュ自動・5 分）が補われること。
  it('selects the Anthropic adapter with bearer auth by default', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/compatible/v1',
        apiKey: 'secret-value',
        model: 'code-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      type: 'openai-compatible',
      adapter: 'anthropic-compatible',
      authType: 'bearer',
      anthropic: {
        version: '2023-06-01',
        betas: [],
        queryParams: {},
        cache: { mode: 'auto', ttl: '5m' },
      },
    });
  });

  // 【補足】protocol: 'openai-responses' で OpenAI Responses API 用アダプターが選ばれること。
  it('selects the OpenAI Responses adapter explicitly', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'openai-responses',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'code-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      type: 'openai-compatible',
      adapter: 'openai-responses',
      authType: 'bearer',
    });
  });

  // 【補足】anthropic 固有設定を明示した場合の正規化。version: false は anthropic-version ヘッダーを送らない指定。
  // betas の重複（'custom-beta' ×2）は 1 つにまとめられる。
  it('parses explicit Anthropic protocol options', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/compatible/v1',
        apiKey: 'secret-value',
        model: 'code-model',
        anthropic: {
          version: false,
          betas: ['custom-beta', 'custom-beta'],
          queryParams: { preview: 'true' },
          cache: { mode: 'auto', ttl: '1h' },
        },
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.anthropic).toEqual({
      version: false,
      betas: ['custom-beta'],
      queryParams: { preview: 'true' },
      cache: { mode: 'auto', ttl: '1h' },
    });
  });

  // 【補足】2 つの誤りを検出すること:
  //   1. protocol が anthropic でないのに anthropic 設定を書いている（置き場所の誤り）
  //   2. ヘッダーに改行を含む値（HTTP ヘッダーインジェクションの危険）、カンマ入り beta 名、
  //      文字列でないクエリパラメーター、未知のキャッシュモード / TTL
  // issue の field はネストした位置（'anthropic.betas[0]' 等）を指す。
  it('rejects unsafe or misplaced Anthropic protocol options', () => {
    const result = parseCustomProviderSettings({
      openai: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'code-model',
        anthropic: {},
      },
      anthropic: {
        protocol: 'anthropic',
        baseUrl: 'https://messages.example.com/v1',
        apiKey: 'secret-value',
        model: 'code-model',
        anthropic: {
          version: 'bad\nvalue',
          betas: ['bad,beta'],
          queryParams: { preview: 1 },
          cache: { mode: 'sometimes', ttl: '1d' },
        },
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues.map((issue) => issue.field)).toEqual(
      expect.arrayContaining([
        'anthropic',
        'anthropic.version',
        'anthropic.betas[0]',
        'anthropic.queryParams.preview',
        'anthropic.cache.mode',
        'anthropic.cache.ttl',
      ]),
    );
  });

  // 【補足】Anthropic アダプターでも authType: 'api-key'（x-api-key ヘッダーでキーを送る方式。types.ts 参照）を選べること。
  it('accepts an explicit api-key override for the Anthropic adapter', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        authType: 'api-key',
        baseUrl: 'https://models.example.com/compatible/v1',
        apiKey: 'secret-value',
        model: 'code-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]?.authType).toBe('api-key');
  });

  // 【補足】未知の protocol / authType はそれぞれ issue になること。
  it('rejects unknown protocols and authentication types', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'other',
        authType: 'cookie',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'code-model',
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'protocol' }),
        expect.objectContaining({ field: 'authType' }),
      ]),
    );
  });

  // 【補足】type: 'alibaba' と protocol: 'anthropic' を組み合わせると、通信は Anthropic 互換で行いつつ、
  // 組み込みモデル・タイムアウト・思考能力などの Alibaba 固有の既定値は維持されること（type と protocol は独立した軸）。
  it('selects the Anthropic adapter while preserving Alibaba behavior', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        type: 'alibaba',
        protocol: 'anthropic',
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      type: 'alibaba',
      adapter: 'anthropic-compatible',
      authType: 'bearer',
      defaultModel: 'qwen3.8-max',
      timeouts: { firstPayloadTimeoutMs: 180_000 },
    });
    expect(
      result.providers[0]?.models.get('qwen3.8-max')?.capabilities.thinking,
    ).toMatchObject({
      modes: ['enabled'],
      requiresBudgetForEnabled: false,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  // 【補足】次の 2 テスト: アダプターは protocol 設定だけで決まり、baseUrl のパス（/compatible-mode や /apps/anthropic）
  // からは推測しないこと。URL から推測すると、ユーザーの意図と違う通信方式になりうるため。
  it('does not couple the Alibaba Anthropic protocol to a base URL path', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        protocol: 'anthropic',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      adapter: 'anthropic-compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });
  });

  it('does not couple the Alibaba OpenAI protocol to a base URL path', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
        apiKey: 'secret-value',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers[0]).toMatchObject({
      adapter: 'alibaba',
      baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
    });
  });

  // 【補足】生成パラメーター（preserve_thinking, top_k, maxTokens 等）はプロバイダー定義ではなく
  // model.preferences[provider/model] に書くべき設定。プロバイダー直下やモデル宣言に書くと拒否し、正しい場所を案内する。
  it('rejects generation parameters at the provider level', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
        preserve_thinking: false,
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual({
      providerId: 'alibaba',
      field: 'preserve_thinking',
      message:
        'Generation parameters must be configured under model.preferences[provider/model].',
    });
  });

  it('rejects generation parameters in model declarations', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        models: [{ model: 'main-model', top_k: 40 }],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        providerId: 'gateway',
        field: 'models[0].top_k',
      }),
    );
  });

  // 【補足】紛らわしい 2 つの設定の区別: maxTokens はリクエストごとの生成設定（preferences に書く）、
  // maxOutputTokens はモデルが出力できる既定の上限（ここに書ける）。誤用時はその違いを説明するメッセージを出す。
  it('distinguishes request maxTokens from the provider output default', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        models: [{ model: 'main-model', maxTokens: 8192 }],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual({
      providerId: 'gateway',
      field: 'models[0].maxTokens',
      message:
        '`maxTokens` is a generation preference and must be configured under model.preferences[provider/model]. To configure the default output token count here, use `maxOutputTokens`.',
    });
  });

  // 【補足】組み込みモデルの一部（maxOutputTokens）だけ上書きしても、他の組み込み能力
  // （ツール対応・画像入力・キャッシュ制御・思考設定・maxTokensField）は保持されること（項目単位のマージ）。
  it('preserves built-in capabilities when an Alibaba model is partially overridden', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
        models: [{ model: 'qwen3.8-max', maxOutputTokens: 16_000 }],
      },
    });

    expect(result.issues).toEqual([]);
    const model = result.providers[0]?.models.get('qwen3.8-max');
    expect(model).toMatchObject({
      maxOutputTokens: 16_000,
      capabilities: {
        tools: true,
        vision: true,
        cacheControl: true,
        thinking: {
          modes: ['enabled'],
          requiresBudgetForEnabled: false,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          requiredBetasForEffort: [],
        },
      },
      maxTokensField: 'max_completion_tokens',
    });
    expect(model).not.toHaveProperty('generationDefaults');
  });

  // 【補足】思考能力を部分的に上書きしても、組み込みの「enabled モードで思考予算（budget）を必須にしない」方針
  // （requiresBudgetForEnabled: false）は引き継がれること。
  it('inherits the built-in Alibaba budget policy in a partial thinking override', () => {
    const result = parseCustomProviderSettings({
      alibaba: {
        protocol: 'anthropic',
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
        apiKey: 'secret-value',
        models: [
          {
            model: 'qwen3.8-max',
            capabilities: {
              thinking: {
                modes: ['enabled'],
                supportsEffort: true,
              },
            },
          },
        ],
      },
    });

    expect(result.issues).toEqual([]);
    expect(
      result.providers[0]?.models.get('qwen3.8-max')?.capabilities.thinking,
    ).toEqual({
      modes: ['enabled'],
      requiresBudgetForEnabled: false,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      requiredBetasForEffort: [],
    });
  });

  // 【補足】思考能力の構造化設定の正規化を 4 パターンで確認する:
  //   - enabled のみ: 思考予算（budget_tokens）必須が既定（requiresBudgetForEnabled: true）、effort 非対応
  //   - adaptive + supportsEffort: effort レベル一覧を省略すると全レベル対応になる
  //   - enabled + adaptive: preferredMode など明示値はそのまま
  //   - modes: []: 思考非対応
  // 'enabled' はモデルに思考を必ずさせるモード、'adaptive' はモデル自身が思考量を決めるモード【推測】。
  it('normalizes structured thinking capabilities', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'enabled-model',
        models: [
          {
            model: 'enabled-model',
            capabilities: { thinking: { modes: ['enabled'] } },
          },
          {
            model: 'adaptive-model',
            capabilities: {
              thinking: {
                modes: ['adaptive'],
                supportsEffort: true,
                requiredBetasForEffort: ['legacy-effort-beta'],
              },
            },
          },
          {
            model: 'dual-mode-model',
            capabilities: {
              thinking: {
                modes: ['enabled', 'adaptive'],
                preferredMode: 'adaptive',
                requiresBudgetForEnabled: false,
                supportsEffort: true,
                supportedEffortLevels: [
                  'low',
                  'medium',
                  'high',
                  'xhigh',
                  'max',
                ],
              },
            },
          },
          {
            model: 'no-thinking-model',
            capabilities: {
              thinking: {
                modes: [],
              },
            },
          },
        ],
      },
    });

    expect(result.issues).toEqual([]);
    expect(
      result.providers[0]?.models.get('enabled-model')?.capabilities.thinking,
    ).toEqual({
      modes: ['enabled'],
      requiresBudgetForEnabled: true,
      supportedEffortLevels: [],
      requiredBetasForEffort: [],
    });
    expect(
      result.providers[0]?.models.get('adaptive-model')?.capabilities.thinking,
    ).toEqual({
      modes: ['adaptive'],
      // `supportsEffort: true` without an explicit list resolves to every level.
      // （訳）明示的な一覧なしの `supportsEffort: true` は、全レベル対応として解決される。
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      requiredBetasForEffort: ['legacy-effort-beta'],
    });
    expect(
      result.providers[0]?.models.get('dual-mode-model')?.capabilities.thinking,
    ).toEqual({
      modes: ['enabled', 'adaptive'],
      preferredMode: 'adaptive',
      requiresBudgetForEnabled: false,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      requiredBetasForEffort: [],
    });
    expect(
      result.providers[0]?.models.get('no-thinking-model')?.capabilities
        .thinking,
    ).toEqual({
      modes: [],
      supportedEffortLevels: [],
      requiredBetasForEffort: [],
    });
  });

  // 【補足】次の 5 テスト: 旧形式・不正な思考能力設定の拒否。
  // thinking: true のような真偽値の旧形式は不可で、オブジェクトで書く必要がある。
  it('rejects boolean thinking capabilities', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'legacy-model',
        models: [
          {
            model: 'legacy-model',
            capabilities: { thinking: true },
          },
        ],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual({
      providerId: 'gateway',
      field: 'models[0].capabilities.thinking',
      message: 'thinking capability must be an object',
    });
  });

  // 【補足】廃止された単数形 thinking.mode は不可（複数形 modes を使う）。
  it('rejects the removed scalar thinking mode', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'conflicting-model',
        models: [
          {
            model: 'conflicting-model',
            capabilities: {
              thinking: {
                mode: 'enabled',
                modes: ['adaptive'],
              },
            },
          },
        ],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        field: 'models[0].capabilities.thinking.mode',
        message: 'thinking.mode has been removed; use thinking.modes',
      }),
    );
  });

  // 【補足】廃止された supportsBudget は不可。予算対応は modes から導出される。
  it('rejects the removed supportsBudget capability', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'budget-model',
        models: [
          {
            model: 'budget-model',
            capabilities: {
              thinking: {
                modes: ['enabled'],
                supportsBudget: true,
              },
            },
          },
        ],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        field: 'models[0].capabilities.thinking.supportsBudget',
        message:
          'thinking.supportsBudget has been removed; budget support is derived from thinking.modes',
      }),
    );
  });

  // 【補足】requiresBudgetForEnabled は enabled モードがあるときだけ意味を持つので、無ければ矛盾として拒否する。
  it('rejects an enabled-budget policy without the enabled mode', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'adaptive-model',
        models: [
          {
            model: 'adaptive-model',
            capabilities: {
              thinking: {
                modes: ['adaptive'],
                requiresBudgetForEnabled: false,
              },
            },
          },
        ],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        field:
          'models[0].capabilities.thinking.requiresBudgetForEnabled',
        message:
          'thinking.requiresBudgetForEnabled requires thinking.modes to include enabled',
      }),
    );
  });

  // 【補足】未知の effort レベル（'turbo'）は、その配列要素の位置を field に示して拒否する。
  it('rejects invalid thinking effort capability levels', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'invalid-model',
        models: [
          {
            model: 'invalid-model',
            capabilities: {
              thinking: {
                modes: ['adaptive'],
                supportsEffort: true,
                supportedEffortLevels: ['high', 'turbo'],
              },
            },
          },
        ],
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        field: 'models[0].capabilities.thinking.supportedEffortLevels[1]',
      }),
    );
  });

  // 【補足】baseUrl / apiKey / model の 3 項目だけの簡潔な設定で動くこと。baseUrl 末尾の '/' は除去される。
  it('supports a concise one-model compatible provider', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1/',
        apiKey: 'secret-value',
        model: 'code-model',
      },
    });

    expect(result.issues).toEqual([]);
    const provider = result.providers[0];
    expect(provider.baseUrl).toBe('https://models.example.com/v1');
    expect(provider.defaultModel).toBe('code-model');
    expect([...provider.models.keys()]).toEqual(['code-model']);
  });

  // 【補足】OpenRouter のように '/' を含むモデル ID（'z-ai/glm-5.3-flash'）をそのまま保持すること。
  it('preserves provider model ids containing slashes', () => {
    const result = parseCustomProviderSettings({
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'secret-value',
        model: 'openrouter/auto',
        models: [
          { model: 'openrouter/auto' },
          { model: 'z-ai/glm-5.3-flash' },
        ],
        routing: { utility: 'z-ai/glm-5.3-flash' },
      },
    });

    expect(result.issues).toEqual([]);
    const provider = result.providers[0];
    expect(provider.defaultModel).toBe('openrouter/auto');
    expect([...provider.models.keys()]).toEqual([
      'openrouter/auto',
      'z-ai/glm-5.3-flash',
    ]);
    expect(provider.routing).toEqual({ utility: 'z-ai/glm-5.3-flash' });
  });

  // 【補足】routing（用途別モデル割り当て。utility = 補助的な処理、summary = 要約）を明示できること。
  // 割り当て先が models に未定義でも暗黙モデルとして生成される（既定コンテキスト 128K）。
  it('accepts explicit purpose routing with or without model metadata', () => {
    const valid = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        models: [{ model: 'main-model' }, { model: 'fast-model' }],
        routing: {
          utility: 'fast-model',
          summary: 'fast-model',
        },
      },
    });
    expect(valid.issues).toEqual([]);
    expect(valid.providers[0]?.routing).toEqual({
      utility: 'fast-model',
      summary: 'fast-model',
    });

    const implicit = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        routing: { utility: 'missing-model' },
      },
    });
    expect(implicit.issues).toEqual([]);
    expect(implicit.providers[0]?.routing).toEqual({
      utility: 'missing-model',
    });
    expect(implicit.providers[0]?.models.get('missing-model')).toMatchObject({
      modelId: 'missing-model',
      implicit: true,
      contextWindow: 128_000,
    });
  });

  // 【補足】旧形式の defaultSmallModel / subagentModel 等はエラーにせず無視し、ルーティングにも使わないこと。
  // 古い設定ファイルでも起動できるようにしつつ、意図しないモデル切り替えを起こさないため。
  it('ignores legacy model tier fields without activating their routing', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        defaultSmallModel: 'small-model',
        defaultMediumModel: 'medium-model',
        defaultLargeModel: 'large-model',
        subagentModel: 'subagent-model',
      },
    });

    expect(result.issues).toEqual([]);
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]?.defaultModel).toBe('main-model');
    expect(result.providers[0]?.routing).toEqual({});
    expect([...result.providers[0].models.keys()]).toEqual(['main-model']);
  });

  // 【補足】セキュリティ観点のテスト:
  //   - baseUrl に認証情報（user:password@）やクエリ（?token=）を含む URL は拒否
  //   - '${MODEL_API_KEY}' のように環境変数が展開されないまま残った apiKey は拒否
  //   - どちらの issue メッセージにも変数名やパスワードが出ない（ログ・画面への漏洩防止）
  it('rejects unresolved keys and unsafe URLs without exposing the key', () => {
    const result = parseCustomProviderSettings({
      gateway: {
        baseUrl: 'https://user:password@models.example.com/v1?token=value',
        apiKey: '${MODEL_API_KEY}',
        model: 'code-model',
      },
    });

    expect(result.providers).toEqual([]);
    expect(result.issues.map((issue) => issue.field)).toEqual([
      'baseUrl',
      'apiKey',
    ]);
    expect(JSON.stringify(result.issues)).not.toContain('MODEL_API_KEY');
    expect(JSON.stringify(result.issues)).not.toContain('password');
  });

  // 【補足】1 つのプロバイダーが不正でも、他の正常なプロバイダーは有効なまま登録されること（巻き添えにしない）。
  it('isolates an invalid provider from valid providers', () => {
    const result = parseCustomProviderSettings({
      valid: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'valid-secret',
        model: 'model-a',
      },
      invalid: {
        baseUrl: 'not-a-url',
        apiKey: 'invalid-secret',
        model: 'model-b',
      },
    });

    expect(result.providers.map((provider) => provider.providerId)).toEqual([
      'valid',
    ]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ providerId: 'invalid', field: 'baseUrl' }),
    );
  });
});
