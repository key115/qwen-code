/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CustomProviderRegistry } from './registry.js';

// 【補足】このファイルの役割: registry.ts の CustomProviderRegistry のテスト。
// CustomProviderRegistry は、settings のカスタムプロバイダー設定をパースして保持し、
// 「モデルキー（'プロバイダーID/モデルID'、例: 'gateway/main-model'）→ プロバイダー」を引けるようにする登録簿。
// config/config.ts が 1 インスタンスを持ち、モデル選択・推論時の接続先解決に使う。
// 主な検証観点:
//   - 公開用の投影（getPublicProviders / getPublicModels / getModelDescriptor）に
//     API キーや baseUrl などの秘密情報が混ざらないこと（UI やログに出る可能性があるため）
//   - 公開用に返したオブジェクトを呼び出し側が書き換えても、レジストリ内部の状態が汚れないこと（防御的コピー）
//   - replace() による状態の丸ごと置き換え、clearCredentials() による資格情報だけの消去

describe('CustomProviderRegistry', () => {
  // 【補足】公開用データには apiKey も baseUrl のホスト名も含まれず、
  // 内部用の getProviderForModel() では実際に接続するための apiKey / baseUrl が得られることを確認する。
  it('keeps secrets out of public projections', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'top-secret-api-key',
        model: 'main-model',
      },
    });

    const publicJson = JSON.stringify(registry.getPublicProviders());
    expect(publicJson).not.toContain('top-secret-api-key');
    expect(publicJson).not.toContain('models.example.com');
    expect(registry.isCustomProviderModel('gateway/main-model')).toBe(true);
    expect(registry.getProviderForModel('gateway/main-model')).toMatchObject({
      providerId: 'gateway',
      apiKey: 'top-secret-api-key',
      baseUrl: 'https://models.example.com/v1',
    });
  });

  // 【補足】モデル ID 自体に '/' が含まれる場合（OpenRouter の 'z-ai/glm-5.3-flash' など）でも、
  // 先頭の 'openrouter/' だけをプロバイダー ID として扱い、残りをモデル ID としてそのまま保つこと。
  it('keeps provider model ids intact after the internal provider prefix', () => {
    const registry = new CustomProviderRegistry();
    const parsed = registry.replace({
      openrouter: {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'secret-value',
        model: 'z-ai/glm-5.3-flash',
        models: [{ model: 'z-ai/glm-5.3-flash' }, { model: 'openrouter/auto' }],
      },
    });

    expect(parsed.issues).toEqual([]);
    expect(
      registry.getModelDescriptor('openrouter/z-ai/glm-5.3-flash'),
    ).toMatchObject({
      providerId: 'openrouter',
      modelId: 'z-ai/glm-5.3-flash',
    });
    expect(
      registry.getModelDescriptor('openrouter/openrouter/auto'),
    ).toMatchObject({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
    });
  });

  // 【補足】getModelDescriptor() が要求されたモデル 1 件の capabilities だけを structuredClone（ディープコピー）すること
  // （全モデルをコピーする無駄をしない）を、vi.spyOn で structuredClone を監視して検証する。
  // 未知のモデルキーではコピー自体が発生しない。最後に、返却値を書き換えても次回の取得結果が変わらない
  // （内部状態と共有していない）ことを確認する。spy は finally で必ず元に戻す。
  it('projects only the requested model while preserving its public descriptor', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'secret-value',
        model: 'main-model',
        models: [{ model: 'main-model' }, { model: 'org/other-model' }],
      },
    });
    const expected = registry
      .getPublicModels()
      .find((model) => model.key === 'gateway/org/other-model')!;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    let descriptor;
    try {
      descriptor = registry.getModelDescriptor(expected.key)!;
      expect(clone).toHaveBeenCalledExactlyOnceWith(expected.capabilities);
      clone.mockClear();
      expect(registry.getModelDescriptor('platform-model')).toBeUndefined();
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
    expect(descriptor).toEqual(expected);
    (descriptor.capabilities.thinking.modes as string[]).push('changed');
    expect(registry.getModelDescriptor(expected.key)).toEqual(expected);
  });

  // 【補足】getPublicModels() が返した入れ子の配列（thinking.modes 等）を push で破壊しても、
  // レジストリ側の値は元のまま（ネストまでコピーされている）であることを確認する。
  // 'as unknown as string[]' は readonly 型を無理やり可変配列として扱うための二段キャスト（テスト専用の手口）。
  // ここでの期待値は alibaba プロバイダーの組み込みデフォルトモデル（qwen3.8-max）の能力値。
  it('isolates nested public capabilities from registry state', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      alibaba: {
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: 'secret-value',
      },
    });

    const publicThinking = registry.getPublicModels()[0]!.capabilities.thinking;
    (publicThinking.modes as unknown as string[]).push('adaptive');
    (publicThinking.supportedEffortLevels as unknown as string[]).push('low');
    (publicThinking.requiredBetasForEffort as unknown as string[]).push(
      'mutated-beta',
    );

    expect(
      registry.getModelDescriptor('alibaba/qwen3.8-max')?.capabilities.thinking,
    ).toEqual({
      modes: ['enabled'],
      requiresBudgetForEnabled: false,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      requiredBetasForEffort: [],
    });
    expect(registry.getPublicModels()[0]?.capabilities.thinking).toEqual({
      modes: ['enabled'],
      requiresBudgetForEnabled: false,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      requiredBetasForEffort: [],
    });
  });

  // 【補足】protocol: 'anthropic' の場合、内部用にはアダプター種別 'anthropic-compatible' や
  // Anthropic 固有設定（betas / queryParams）が保持され、公開用には format: 'anthropic' だけが出ること。
  // queryParams の access_token も秘密情報なので公開用データに出てはいけない。
  it('projects Anthropic protocol metadata without exposing credentials', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      gateway: {
        protocol: 'anthropic',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'anthropic-secret',
        model: 'main-model',
        anthropic: {
          version: false,
          betas: ['custom-beta'],
          queryParams: { access_token: 'query-secret' },
        },
      },
    });

    expect(registry.getProviderForModel('gateway/main-model')).toMatchObject({
      adapter: 'anthropic-compatible',
      authType: 'bearer',
      anthropic: {
        version: false,
        betas: ['custom-beta'],
        queryParams: { access_token: 'query-secret' },
      },
    });
    expect(registry.getPublicModels()).toMatchObject([
      { key: 'gateway/main-model', format: 'anthropic' },
    ]);
    expect(JSON.stringify(registry.getPublicProviders())).not.toContain(
      'anthropic-secret',
    );
    expect(JSON.stringify(registry.getPublicProviders())).not.toContain(
      'query-secret',
    );
  });

  // 【補足】protocol: 'openai-responses' は、アダプターは 'openai-responses' だが
  // メッセージ形式（format）は 'openai' として公開されることを確認する。
  it('projects secret-free Responses adapter metadata with OpenAI format', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      gateway: {
        protocol: 'openai-responses',
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'responses-secret',
        model: 'main-model',
      },
    });

    expect(registry.getProviderForModel('gateway/main-model')).toMatchObject({
      adapter: 'openai-responses',
    });
    expect(registry.getPublicModels()).toMatchObject([
      {
        key: 'gateway/main-model',
        adapter: 'openai-responses',
        format: 'openai',
      },
    ]);
    expect(JSON.stringify(registry.getPublicProviders())).not.toContain(
      'responses-secret',
    );
  });

  // 【補足】replace() の第 2 引数（設定などで参照されているモデルキー一覧）に、
  // 設定上は宣言されていないモデル（'alibaba/qwen-plus'）があれば、既定値で「暗黙モデル（implicit: true）」として生成すること。
  // 登録されていないプロバイダー（qoder / missing）のキーは無視される。
  // これがないと、以前選択したモデルが設定に明記されていないだけで使えなくなる。
  it('materializes a referenced provider model without declared metadata', () => {
    const registry = new CustomProviderRegistry();
    const parsed = registry.replace(
      {
        alibaba: {
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          apiKey: 'secret-value',
        },
      },
      ['alibaba/qwen-plus', 'qoder/ultimate', 'missing/model'],
    );

    expect(parsed.issues).toEqual([]);
    expect(registry.isCustomProviderModel('alibaba/qwen-plus')).toBe(true);
    expect(registry.isCustomProviderModel('qoder/ultimate')).toBe(false);
    expect(registry.isCustomProviderModel('missing/model')).toBe(false);
    expect(registry.getModelDescriptor('alibaba/qwen-plus')).toMatchObject({
      providerId: 'alibaba',
      modelId: 'qwen-plus',
      implicit: true,
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      capabilities: {
        tools: true,
        vision: false,
        thinking: {
          modes: ['enabled'],
          requiresBudgetForEnabled: false,
        },
      },
    });
    expect(registry.getPublicModels()).toContainEqual(
      expect.objectContaining({
        key: 'alibaba/qwen-plus',
        implicit: true,
      }),
    );
  });

  // 【補足】廃止済みの image 設定を含むプロバイダーは登録されず、tools.imageGen への移行を促す issue が出ること。
  it('does not register providers with the removed image configuration', () => {
    const registry = new CustomProviderRegistry();
    const parsed = registry.replace({
      gateway: {
        baseUrl: 'https://models.example.com/v1',
        apiKey: 'chat-secret-key',
        model: 'main-model',
        image: {
          type: 'alibaba',
          baseUrl: 'https://dashscope.aliyuncs.com',
          apiKey: 'image-secret-key',
        },
      },
    });

    expect(parsed.providers).toEqual([]);
    expect(parsed.issues).toContainEqual(
      expect.objectContaining({
        field: 'image',
        message: expect.stringContaining('tools.imageGen'),
      }),
    );
    expect(registry.getModelDescriptor('gateway/main-model')).toBeUndefined();
  });

  // 【補足】API キーの差し替え（credential rotation）や別プロバイダーの baseUrl 変更があっても、
  // モデルの公開記述子（descriptor）は変わらないこと。記述子が変わると UI 側でモデルが別物扱いされる恐れがある。
  it('keeps a model descriptor stable across credential rotation and unrelated provider updates', () => {
    const registry = new CustomProviderRegistry();
    const provider = {
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'old-secret',
      model: 'main-model',
    };
    registry.replace({ first: provider, second: provider });
    const descriptor = registry.getModelDescriptor('first/main-model')!;

    registry.replace({
      first: { ...provider, apiKey: 'new-secret' },
      second: { ...provider, baseUrl: 'https://changed.example/v1' },
    });

    expect(registry.getModelDescriptor('first/main-model')).toEqual(descriptor);
    expect(registry.getProviderForModel('first/main-model')?.apiKey).toBe(
      'new-secret',
    );
    expect(JSON.stringify(descriptor)).not.toContain('old-secret');
    expect(JSON.stringify(descriptor)).not.toContain('gateway.example');
  });

  // 【補足】clearCredentials() 後も「このモデルはカスタムプロバイダーのもの」という所属情報は残り、
  // 秘密情報（apiKey / queryParams）だけが消えること。その後 replace() で新しいキーを受け入れられることも確認する。
  it('retains model ownership when credentials are cleared and accepts rotated ones', () => {
    const registry = new CustomProviderRegistry();
    const provider = {
      protocol: 'anthropic',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'secret',
      model: 'main-model',
      anthropic: { queryParams: { access_token: 'query-secret' } },
    };
    registry.replace({ gateway: provider });
    const descriptor = registry.getModelDescriptor('gateway/main-model')!;
    registry.clearCredentials();
    expect(registry.isCustomProviderModel('gateway/main-model')).toBe(true);
    expect(registry.getModelDescriptor('gateway/main-model')).toEqual(
      descriptor,
    );
    expect(
      JSON.stringify(registry.getProviderForModel('gateway/main-model')),
    ).not.toContain('secret');
    registry.replace({ gateway: { ...provider, apiKey: 'rotated-secret' } });
    expect(registry.getProviderForModel('gateway/main-model')?.apiKey).toBe(
      'rotated-secret',
    );
  });

  // 【補足】replace() は差分マージではなく全体置き換え（前回の 'first' は消える）であること、
  // clear() で全て空になることを確認する。
  it('replaces state atomically and supports explicit clearing', () => {
    const registry = new CustomProviderRegistry();
    registry.replace({
      first: {
        baseUrl: 'https://first.example.com/v1',
        apiKey: 'secret-value',
        model: 'model-a',
      },
    });
    registry.replace({
      second: {
        baseUrl: 'https://second.example.com/v1',
        apiKey: 'secret-value',
        model: 'model-b',
      },
    });

    expect(registry.isCustomProviderModel('first/model-a')).toBe(false);
    expect(registry.isCustomProviderModel('second/model-b')).toBe(true);

    registry.clear();
    expect(registry.getPublicProviders()).toEqual([]);
    expect(registry.getPublicModels()).toEqual([]);
  });
});
