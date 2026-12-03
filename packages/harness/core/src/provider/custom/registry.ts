/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createImplicitCustomProviderModel,
  parseCustomProviderSettings,
} from './parser.js';
import {
  customProviderModelKey,
  type CustomProviderModelDescriptor,
  type CustomProviderModelRuntime,
  type CustomProviderParseResult,
  type CustomProviderPublicDescriptor,
  type CustomProviderRuntime,
} from './types.js';

// 【補足】このファイルの役割: 解析済みのカスタムプロバイダー設定をメモリ上に保持し、
// 「モデルキー（"プロバイダーID/モデルID"）→ どのプロバイダーの設定か」を引けるようにするレジストリ。
// 秘密情報（API キー）を含む CustomProviderRuntime を内部に持ち、外部向けには秘密を除いた
// 記述子（getPublicProviders / getPublicModels / getModelDescriptor）を返す。
// インスタンスは packages/harness/core/src/config/config.ts の Config が 1 つ保持し、設定の読み込み時に
// replace()、無効化時に clear() / clearCredentials() を呼ぶ。hooks/hookEventHandler.ts なども
// getCustomProviderRegistry() 経由で参照する。
export class CustomProviderRegistry {
  // 【補足】providers: プロバイダーID → 実行時設定、modelToProvider: モデルキー → プロバイダーID（逆引き索引）。
  private providers = new Map<string, CustomProviderRuntime>();
  private modelToProvider = new Map<string, string>();

  // 【補足】設定（settings の生データ）を解析して、保持内容を丸ごと入れ替える。
  // referencedModelKeys は「設定のモデル一覧には無いが、既に別の場所（モデル選択の好み設定など）で
  // 参照されているモデルキー」。該当プロバイダーのモデルとして暗黙モデル（implicit: 能力を推定した既定値）を
  // 補って登録するので、ユーザーが一覧に書き忘れたモデルも選択状態を失わずに使える。
  // 新しい Map を作ってから最後にまとめて差し替えるので、途中で例外が出ても古い状態が中途半端に壊れない。
  replace(
    settings: unknown,
    referencedModelKeys: readonly string[] = [],
  ): CustomProviderParseResult {
    const parsed = parseCustomProviderSettings(settings);
    const nextProviders = new Map<string, CustomProviderRuntime>();
    const nextModelToProvider = new Map<string, string>();
    for (const provider of parsed.providers) {
      const models = new Map(provider.models);
      for (const modelKey of referencedModelKeys) {
        const modelId = modelIdForProvider(modelKey, provider.providerId);
        if (modelId && !models.has(modelId)) {
          models.set(
            modelId,
            createImplicitCustomProviderModel(modelId, provider.type),
          );
        }
      }
      nextProviders.set(provider.providerId, { ...provider, models });
      for (const modelId of models.keys()) {
        nextModelToProvider.set(
          customProviderModelKey(provider.providerId, modelId),
          provider.providerId,
        );
      }
    }
    this.providers = nextProviders;
    this.modelToProvider = nextModelToProvider;
    return { ...parsed, providers: [...nextProviders.values()] };
  }

  clear(): void {
    this.providers = new Map();
    this.modelToProvider = new Map();
  }

  /** Revoke transport credentials while retaining secret-free model ownership. （通信用の資格情報を取り消しつつ、秘密を含まない「どのモデルがどのプロバイダーのものか」の情報は残す） */
  // 【補足】API キー・ベース URL・Anthropic 設定を空にする。config.ts の deactivateCustomProviders()
  // （未ログイン・機能無効化などで機能を止めるとき）から呼ばれ、モデルの所属情報は保ったまま実際の通信だけを不可能にする。
  clearCredentials(): void {
    this.providers = new Map(
      [...this.providers].map(([id, provider]) => [
        id,
        {
          ...provider,
          apiKey: '',
          baseUrl: '',
          anthropic: undefined,
        },
      ]),
    );
  }

  isCustomProviderModel(modelKey: string | undefined): boolean {
    return modelKey !== undefined && this.modelToProvider.has(modelKey);
  }

  getProviderForModel(modelKey: string): CustomProviderRuntime | undefined {
    const providerId = this.modelToProvider.get(modelKey);
    return providerId ? this.providers.get(providerId) : undefined;
  }

  /** 单个模型的无密钥描述；取不到归属 provider 或模型时返回 undefined。 （1 モデル分の秘密を含まない記述。所属プロバイダーかモデルが見つからなければ undefined を返す） */
  // 【補足】モデルキーの最初の '/' より後ろをモデル ID として取り出す（モデル ID 自体に '/' を含んでもよい）。
  getModelDescriptor(
    modelKey: string,
  ): CustomProviderModelDescriptor | undefined {
    const provider = this.getProviderForModel(modelKey);
    if (!provider) return undefined;
    const model = provider.models.get(
      modelKey.slice(modelKey.indexOf('/') + 1),
    );
    return model ? toModelDescriptor(provider, model) : undefined;
  }

  getPublicProviders(): readonly CustomProviderPublicDescriptor[] {
    return [...this.providers.values()].map((provider) => {
      const models = [...provider.models.values()].map((model) =>
        toModelDescriptor(provider, model),
      );
      return {
        providerId: provider.providerId,
        displayName: provider.displayName,
        defaultModelKey: customProviderModelKey(
          provider.providerId,
          provider.defaultModel,
        ),
        models,
      };
    });
  }

  getPublicModels(): readonly CustomProviderModelDescriptor[] {
    return this.getPublicProviders().flatMap((provider) => provider.models);
  }
}

// 【補足】実行時設定（秘密あり）から公開用記述子（秘密なし）への変換。apiKey・baseUrl は含めない。
// format はアダプター種別から決める（anthropic-compatible → 'anthropic'、gemini → 'gemini'、それ以外 → 'openai'）。
// capabilities は structuredClone で深いコピーにして、受け取った側の変更が内部状態に波及しないようにする。
// `true as const` はリテラル型 true として扱わせるための指定（型の `?: true` に合わせる）。
function toModelDescriptor(
  provider: CustomProviderRuntime,
  model: CustomProviderModelRuntime,
): CustomProviderModelDescriptor {
  return {
    key: customProviderModelKey(provider.providerId, model.modelId),
    providerId: provider.providerId,
    providerDisplayName: provider.displayName,
    adapter: provider.adapter,
    format:
      provider.adapter === 'anthropic-compatible'
        ? 'anthropic'
        : provider.adapter === 'gemini'
          ? 'gemini'
          : 'openai',
    modelId: model.modelId,
    displayName: model.displayName,
    contextWindow: model.contextWindow,
    ...(model.contextWindowEstimated
      ? { contextWindowEstimated: true as const }
      : {}),
    maxOutputTokens: model.maxOutputTokens,
    ...(model.implicit ? { implicit: true as const } : {}),
    capabilities: structuredClone(model.capabilities),
    defaultThinkingEnabled: model.generationDefaults?.reasoning?.enabled,
  };
}

// 【補足】モデルキーが指定プロバイダーのもの（"providerId/" で始まる）ならモデル ID 部分を返す。
// 違う、またはモデル ID が空なら undefined。例: ("my-llm/gpt-4o", "my-llm") → "gpt-4o"。
function modelIdForProvider(
  modelKey: string,
  providerId: string,
): string | undefined {
  const prefix = `${providerId}/`;
  if (!modelKey.startsWith(prefix)) return undefined;
  const modelId = modelKey.slice(prefix.length);
  return modelId || undefined;
}
