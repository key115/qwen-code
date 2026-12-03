/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsService } from '@qwen-code/resource';

import stripJsonComments from 'strip-json-comments';
import { Storage } from '../../config/storage.js';
import { runLogger } from '../../utils/runLogger.js';
import { CustomClientImpl } from '../../client/customClientImpl.js';
import type {
  CustomProviderModelRuntime,
  CustomProviderRuntime,
} from '../custom/types.js';
import { parseCustomProviderSettings } from '../custom/parser.js';
import { customProviderModelKey } from '../custom/types.js';
import type { Model } from '../model/model.js';
import type { ModelCacheControl } from '../modelStreamRequest.js';
import type { ModelProvider } from '../modelProvider.js';
import type { ModelProtocol } from '../transport/modelProtocol.js';
import {
  ANTHROPIC_MESSAGES,
  OPENAI_CHAT_COMPLETIONS,
  OPENAI_RESPONSES,
  GOOGLE_GEMINI,
} from '../transport/modelProtocol.js';
import type { ModelTransportManager } from '../transport/modelTransportManager.js';
import { CustomModelProvider } from './customModelProvider.js';
import { CustomProviderConfig } from './customProviderConfig.js';
import type { ModelConfigStoreScope } from './modelConfigStore.js';
import { getCustomProviderComposer } from './customProviderComposers.js';

// 【補足】このファイルの役割: settings.json の `providers` ブロック（利用者定義のカスタムプロバイダー）から
// CustomModelProvider インスタンスを組み立てるファクトリー群。
// - 流れ: settings テキスト → JSON パース → provider/custom/parser.ts で検証・正規化（CustomProviderRuntime）
//   → customProviderConfigFromRuntime() で CustomProviderConfig に変換 → new CustomModelProvider。
// - 主な呼び出し元: modelProviderManager.ts（ユーザー/ローカル settings のプロバイダー生成、
//   loadProjectCustomProviderConfigs によるプロジェクト設定の読み込み）、index.ts 経由の外部利用。
// - 壊れたエントリは警告ログを出してスキップし、他のプロバイダーの生成は続行する（起動を止めない方針）。

/** adapter 即 wire 形态：按 adapter 定协议，与 parser 的 protocol 解析一一对应。 */
// （上の中国語コメントの訳）adapter は通信（wire）形式そのもの。adapter ごとにプロトコルを決め、
// parser 側の protocol 解析と 1 対 1 に対応させる。
// 【補足】例: 'openai-compatible' と 'alibaba'（DashScope）はどちらも OpenAI Chat Completions 形式で通信する。
const ADAPTER_PROTOCOLS: Record<
  CustomProviderRuntime['adapter'],
  ModelProtocol
> = {
  'openai-compatible': OPENAI_CHAT_COMPLETIONS,
  alibaba: OPENAI_CHAT_COMPLETIONS,
  'openai-responses': OPENAI_RESPONSES,
  'anthropic-compatible': ANTHROPIC_MESSAGES,
  gemini: GOOGLE_GEMINI,
};

/** 运行时模型投影成新栈 Model：source 归属 provider，key 带 providerId 前缀。 */
// （上の中国語コメントの訳）ランタイムのモデル定義を新スタックの Model 型へ変換する。source には所属
// provider を入れ、key には providerId を接頭辞として付ける。
// 【補足】key の具体的な形式は provider/custom/types.ts の customProviderModelKey() が決める。
// モデルの能力（ツール対応・画像対応・思考レベル）とコンテキスト長・既定の出力トークン上限もここで写す。
export function customModelFromRuntime(
  provider: Pick<CustomProviderRuntime, 'providerId'>,
  model: CustomProviderModelRuntime,
): Model {
  const thinking = model.capabilities.thinking;
  const reasoningSupported = thinking.modes.length > 0;
  return {
    source: provider.providerId,
    key: customProviderModelKey(provider.providerId, model.modelId),
    displayName: model.displayName,
    capabilities: {
      tools: model.capabilities.tools,
      vision: model.capabilities.vision,
      reasoning: {
        supported: reasoningSupported,
        // 'none' 在首位表示支持显式关闭思考；其余档位沿用配置声明。
        // （上の中国語コメントの訳）先頭の 'none' は「思考を明示的にオフにできる」ことを表す。残りの段階は設定の宣言どおり。
        supportedEfforts: reasoningSupported
          ? ['none', ...thinking.supportedEffortLevels]
          : [],
      },
      contextWindows: [{ tokens: model.contextWindow }],
    },
    limits: {
      maxContextTokens: model.contextWindow,
    },
    defaultModelConfig: {
      context: { maxOutputTokens: model.maxOutputTokens },
    },
  };
}

/** CustomProviderRuntime → CustomProviderConfig：模型清单与 routing 表随投影带入。 */
// （上の中国語コメントの訳）CustomProviderRuntime から CustomProviderConfig へ変換する。モデル一覧と routing 表も一緒に引き継ぐ。
export function customProviderConfigFromRuntime(
  provider: CustomProviderRuntime,
): CustomProviderConfig {
  return new CustomProviderConfig({
    providerId: provider.providerId,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    authType: provider.authType,
    models: [...provider.models.values()].map((model) =>
      customModelFromRuntime(provider, model),
    ),
    protocol: ADAPTER_PROTOCOLS[provider.adapter],
    firstPayloadTimeoutMs: provider.timeouts.firstPayloadTimeoutMs,
    streamIdleTimeoutMs: provider.timeouts.streamIdleTimeoutMs,
    routing: provider.routing,
    promptCache: resolvePromptCache(provider),
  });
}

/**
 * Anthropic adapter 按 provider 级 cache.mode 统一开关；其余 adapter 按模型声明的
 * cacheControl 能力开启。5m 是服务端默认 TTL，不落 ttl 字段以兼容不认该字段的网关。
 *
 * 日本語（上の中国語コメントの訳）
 * Anthropic adapter では provider 単位の cache.mode で一括オン/オフする。それ以外の adapter では、
 * モデルが cacheControl 能力を宣言している場合だけ有効にする。5 分はサーバー側の既定 TTL なので、
 * その場合は ttl 項目を書かない（ttl 項目を理解しないゲートウェイとの互換のため）。
 * 【補足】戻り値は「モデル key → キャッシュ断点の指定」の Map。Map に無いモデルはキャッシュ断点を付けない
 * （customPromptCache.ts の applyPromptCachePolicy が既存マーカーを除去する）。
 */
function resolvePromptCache(
  provider: CustomProviderRuntime,
): ReadonlyMap<string, ModelCacheControl> {
  const cache = provider.anthropic?.cache;
  if (provider.adapter === 'anthropic-compatible' && cache?.mode !== 'auto') {
    return new Map();
  }
  const breakpoint: ModelCacheControl =
    cache?.ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
  return new Map(
    [...provider.models.values()]
      .filter(
        (model) =>
          provider.adapter === 'anthropic-compatible' ||
          model.capabilities.cacheControl === true,
      )
      .map((model) => [
        customProviderModelKey(provider.providerId, model.modelId),
        breakpoint,
      ]),
  );
}

// 【補足】1 つのランタイム定義からプロバイダーを生成する。HTTP クライアント（CustomClientImpl）は
// 設定（baseUrl・API キー・タイムアウト）を束縛した状態で作られる。
export function createCustomModelProvider(
  runtime: CustomProviderRuntime,
  transportManager: ModelTransportManager,
  settingsService: SettingsService,
  scope: ModelConfigStoreScope,
  cwd?: string,
): CustomModelProvider {
  const config = customProviderConfigFromRuntime(runtime);
  return new CustomModelProvider({
    transportManager,
    config,
    client: new CustomClientImpl({ customProviderConfig: config }),
    settingsService,
    scope,
    cwd,
  });
}

/**
 * settings providers 块 → CustomModelProvider 列表。
 * 坏配置按条目降级为缺席并逐条 warn，不阻塞其余 provider 装配。
 *
 * 日本語（上の中国語コメントの訳）
 * settings の providers ブロックを CustomModelProvider の一覧に変換する。
 * 壊れた設定はエントリ単位で「存在しない」扱いに格下げし、1 件ずつ警告を出す。他の provider の組み立ては止めない。
 * 【補足】手順:
 *   1. providerId ごとに composer（customProviderComposers.ts）が登録されているか確認し、あれば専用の組み立て
 *      関数で生成（例外は警告のみ）
 *   2. 残りを汎用パーサー parseCustomProviderSettings で検証し、問題（issues）は警告ログに出す
 *   3. composer 生成分 + 汎用生成分を連結して返す
 */
export function createCustomModelProviders(
  providersSettings: unknown,
  transportManager: ModelTransportManager,
  settingsService: SettingsService,
  scope: ModelConfigStoreScope,
  cwd?: string,
): ModelProvider[] {
  // Reserved ids (account-backed providers) are composed by their owner and
  // filtered out before the generic parser, which intentionally rejects them.
  //
  // 日本語
  // 予約済み ID（アカウント連携型プロバイダー）は所有者側の composer が組み立て、汎用パーサーに渡す前に
  // 取り除く。汎用パーサーはこれらの ID を意図的に拒否するため。
  const composed: ModelProvider[] = [];
  let genericSettings = providersSettings;
  if (
    providersSettings &&
    typeof providersSettings === 'object' &&
    !Array.isArray(providersSettings)
  ) {
    const rest: Record<string, unknown> = {};
    for (const [providerId, value] of Object.entries(providersSettings)) {
      const composer = getCustomProviderComposer(providerId);
      if (!composer) {
        rest[providerId] = value;
        continue;
      }
      try {
        const provider = composer({
          providerId,
          value,
          transportManager,
          settingsService,
          scope,
          cwd,
        });
        if (provider) composed.push(provider);
      } catch (error) {
        runLogger.warn(
          `[custom-provider] ${providerId}: compose failed: ${error}`,
        );
      }
    }
    genericSettings = rest;
  }
  const { providers, issues } = parseCustomProviderSettings(genericSettings);
  for (const issue of issues) {
    runLogger.warn(
      `[custom-provider] ${issue.providerId}${issue.field ? `.${issue.field}` : ''}: ${issue.message}`,
    );
  }
  return [
    ...composed,
    ...providers.map((runtime) =>
      createCustomModelProvider(
        runtime,
        transportManager,
        settingsService,
        scope,
        cwd,
      ),
    ),
  ];
}

/**
 * 共用工厂：若干份 settings 文件文本（按优先级排列，后者覆盖同 providerId）
 * → CustomModelProvider 列表。逐份取 providers 块浅合并后交给
 * createCustomModelProviders；文本缺失/块缺失/坏块按空处理。JSON 解析
 * 异常由调用方 try/catch 定归属 warn，这里直接抛。
 *
 * 日本語（上の中国語コメントの訳）
 * 共用ファクトリー: 複数の settings ファイルのテキスト（優先度順に並び、後のものが同じ providerId を上書き）
 * から CustomModelProvider の一覧を作る。各ファイルの providers ブロックを浅くマージしてから
 * createCustomModelProviders に渡す。テキストやブロックが無い・ブロックが壊れている場合は空として扱う。
 * JSON パースの例外は、どのファイルの問題として警告するかを呼び出し側の try/catch が決めるので、ここではそのまま投げる。
 */
export function createCustomModelProvidersFromSettingsTexts(
  texts: ReadonlyArray<string | undefined | null>,
  transportManager: ModelTransportManager,
  settingsService: SettingsService,
  scope: ModelConfigStoreScope,
  cwd?: string,
): ModelProvider[] {
  return createCustomModelProviders(
    mergeProviderSettingsTexts(texts),
    transportManager,
    settingsService,
    scope,
    cwd,
  );
}

// 【補足】settings テキストを順にパースし、providers ブロックを Object.assign で浅くマージする
// （providerId 単位で後勝ち。同じ providerId の中身はマージせず丸ごと置き換え）。
// 先頭の BOM（﻿）を除去し、strip-json-comments で JSONC（コメント付き JSON）にも対応する。
function mergeProviderSettingsTexts(
  texts: ReadonlyArray<string | undefined | null>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const text of texts) {
    if (!text) continue;
    const block = (
      JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, ''))) as {
        providers?: unknown;
      }
    )['providers'];
    if (block && typeof block === 'object' && !Array.isArray(block)) {
      Object.assign(merged, block);
    }
  }
  return merged;
}

/**
 * 项目级 CustomProviderConfig 读取：按会话 cwd 读 project + local 两档
 * settings 的 providers 块（local 覆盖 project），只返回配置，不创建实例。
 * 工作区是 home 目录时不读项目层；文件缺失/损坏/读取异常只 warn 留空，
 * 不在装配期抛错。
 *
 * 日本語（上の中国語コメントの訳）
 * プロジェクトレベルの CustomProviderConfig を読み込む。セッションの cwd に基づき project と local の 2 段階の
 * settings の providers ブロックを読み（local が project を上書き）、設定だけを返してインスタンスは作らない。
 * ワークスペースがホームディレクトリの場合はプロジェクト層を読まない。ファイルの欠落・破損・読み取り例外は
 * 警告のみで空を返し、組み立て時に例外を投げない。
 * 【補足】ホームディレクトリを除外するのは、~/.qwen/settings.json がユーザー設定と同じ場所になり、
 * プロジェクト設定として二重に読み込まれるのを防ぐため【推測】。呼び出し元は modelProviderManager.ts。
 */
export function loadProjectCustomProviderConfigs(
  settingsService: SettingsService,
  cwd = process.cwd(),
): CustomProviderConfig[] {
  try {
    const storage = new Storage(cwd);
    if (storage.isWorkspaceHomeDir()) return [];
    const sources = settingsService.getProjectSettingsSources(
      storage.getWorkspaceSettingsPath(),
      storage.getWorkspaceLocalSettingsPath(),
    );
    const { providers, issues } = parseCustomProviderSettings(
      mergeProviderSettingsTexts([sources.project.read(), sources.local.read()]),
    );
    for (const issue of issues) {
      runLogger.warn(
        `[custom-provider] ${issue.providerId}${issue.field ? `.${issue.field}` : ''}: ${issue.message}`,
      );
    }
    return providers.map(customProviderConfigFromRuntime);
  } catch (error) {
    runLogger.warn(
      `[custom-model-provider] build project custom providers failed: ${error}`,
    );
    return [];
  }
}
