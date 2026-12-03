/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 各 Framework（acpAppFramework.ts・daemonAppFramework.ts など）が共通で使う
// リソース初期化・破棄の補助関数群。
// - createPublicTransports / createPublicProviders: LLM との通信方式とモデルプロバイダーの一覧を作る
// - initializeResources / initializePlugins / initializeMcp: 初期化に失敗したら自分で後片付けしてから例外を投げる
// - disposeInOrder: 破棄処理を順番に全部試み、失敗はまとめて報告する

import {
  ChatCompletionsTransport,
  MessagesTransport,
  ResponsesTransport,
  GeminiTransport,
  createCustomModelProvidersFromSettingsTexts,
  getDefaultAuthType,
  isQoderAccountRegion,
  QODER_ENV_ACCOUNT_REGION,
  registerQwenSubscriptionProviderComposer,
  resolveEffectiveAuthType,
  Storage,
  runLogger,
} from '@qwen-code/core';
import { AuthType } from '@qwen-code/resource';
import type { ResourceService } from '@qwen-code/resource';
import type {
  ModelProvider,
  McpManager,
  ModelTransportManager,
  QoderAccountRegion,
} from '@qwen-code/core';
import { initializeUserResources } from '../config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import type { AppPluginRegistry } from '../app-plugins/registry.js';
import type { SettingsService } from '@qwen-code/resource';
import {
  createQoderProviders,
  isQoderAccountConfigured,
  resolveConfiguredQoderRegion,
} from '../auth/qoderProviders.js';

// 【補足】オープンソース版で使える LLM 通信方式（transport）の一覧。
// OpenAI 互換 Chat Completions、Anthropic Messages、OpenAI Responses、Gemini の 4 種類。
// ModelTransportManager に登録され、各プロバイダーが自分の API 形式に合う transport を選ぶ。
export function createPublicTransports() {
  return [
    new ChatCompletionsTransport(),
    new MessagesTransport(),
    new ResponsesTransport(),
    new GeminiTransport(),
  ];
}
// 【補足】Qoder アカウントのリージョンを決める。優先順位は 環境変数 > 保存済み設定 > 設定ファイルから推定。
function resolveQoderProviderRegion(
  savedRegion?: string,
  env: NodeJS.ProcessEnv = process.env,
): QoderAccountRegion {
  const envRegion = env[QODER_ENV_ACCOUNT_REGION]?.trim().toLowerCase();
  if (isQoderAccountRegion(envRegion)) return envRegion;
  if (isQoderAccountRegion(savedRegion)) return savedRegion;
  return resolveConfiguredQoderRegion();
}

/**
 * 会话级 provider 贡献：每次调用新建一组实例，归调用方会话的 manager 启停。
 * 主模型在选模时由 manager 通过 context 传入，构造期不绑定会话查询。
 *
 * Qwen Account 由 settings.providers 里的保留条目组合而成（见订阅 provider 的
 * composer）；未登录时不生成，条目也不会列出不可用模型。
 *
 * Qoder provider 在认证类型为 `qoder-oauth` 或已存在 Qoder 账号时构造。
 *
 * 日本語
 * セッション単位のプロバイダー提供：呼ぶたびに新しいインスタンス群を作り、その起動・停止は呼び出し元セッションの
 * マネージャーが管理する。主モデルはモデル選択時にマネージャーが context 経由で渡すので、構築時にはセッションの
 * 問い合わせに結び付けない。
 *
 * Qwen Account は settings.providers の予約エントリーから組み立てられる（サブスクリプション用プロバイダーの
 * composer を参照）。未ログインなら生成せず、エントリーにも使えないモデルは並ばない。
 *
 * Qoder プロバイダーは、認証タイプが `qoder-oauth` のとき、または Qoder アカウントがすでに存在するときに構築する。
 */
export function createPublicProviders(
  settings: SettingsService,
  transports: ModelTransportManager,
  selectedAuthType?: AuthType | string,
  qoderRegion?: string,
): readonly ModelProvider[] {
  // 【補足】処理の流れ:
  // 1. Qwen サブスクリプション用プロバイダーの組み立て関数を登録
  // 2. ~/.qwen/settings.json の生テキストからカスタムプロバイダーを作る（失敗しても警告ログのみで続行）
  // 3. 条件を満たせば Qoder プロバイダーを追加
  // 各 Framework の createModelProviders() から、セッションを作るたびに呼ばれる。
  registerQwenSubscriptionProviderComposer();
  const providers: ModelProvider[] = [];
  try {
    const source = settings.peekUserSettingsSource(
      Storage.getGlobalSettingsPath(),
    );
    providers.push(
      ...createCustomModelProvidersFromSettingsTexts(
        [source?.read()],
        transports,
        settings,
        'user',
      ),
    );
  } catch (error) {
    runLogger.warn(
      `[app-framework] build user-level custom providers failed: ${error}`,
    );
  }

  const effectiveAuthType = resolveEffectiveAuthType(selectedAuthType);
  // Register the Qoder provider for `qoder-oauth`, and also when a Qoder
  // account already exists while settings point at another provider, so an
  // existing login keeps contributing models to `/model`.
  // `qoder-oauth` の場合に Qoder プロバイダーを登録する。
  // ほかのプロバイダーを選択していても Qoder のアカウントがすでにあるなら登録し、
  // ログイン済みモデルを `/model` に引き続き表示する。
  const defaultQoderOAuth =
    getDefaultAuthType() === AuthType.QODER_OAUTH;
  const useQoderProvider =
    effectiveAuthType === AuthType.QODER_OAUTH ||
    (defaultQoderOAuth && isQoderAccountConfigured());
  if (useQoderProvider) {
    try {
      providers.push(
        ...createQoderProviders(
          settings,
          transports,
          resolveQoderProviderRegion(qoderRegion),
        ),
      );
    } catch (error) {
      runLogger.warn(
        `[app-framework] build Qoder OAuth providers failed: ${error}`,
      );
    }
  } else {
    runLogger.debug(
      `[app-framework] Qoder OAuth provider skipped (authType=${effectiveAuthType})`,
    );
  }
  return providers;
}
/** Every release is attempted; callers list dependencies in their own shutdown order. */
// すべての解放処理を試みる。依存先はそれぞれの終了順に合わせて呼び出し元が列挙する。
export async function disposeInOrder(
  actions: Array<() => unknown | Promise<unknown>>,
): Promise<void> {
  const failures: unknown[] = [];
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, 'Framework disposal failed');
}

/** Initialization helpers own partial-failure cleanup, not entry selection or state. */
// 初期化の補助関数が担当するのは、部分的な失敗の後片付け。起動経路の選択や状態は扱わない。
export async function initializeResources(
  resource: ResourceService,
  settings: LoadedSettings,
  signal: AbortSignal,
  snapshot: boolean,
): Promise<ResourceService> {
  try {
    // 【補足】snapshot が true なら、ユーザーのスキル・エージェント等を先読みする（config/config.ts の
    // initializeUserResources）。途中で失敗・キャンセルされたら resource を破棄してから例外を投げ直し、
    // 破棄も失敗した場合は両方のエラーを AggregateError にまとめる。
    if (snapshot) await initializeUserResources(resource, settings);
    signal.throwIfAborted();
    return resource;
  } catch (error) {
    try {
      await resource.dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Resource initialization and cleanup failed',
      );
    }
    throw error;
  }
}
// 【補足】initializeResources と同じ「失敗したら自分で片付ける」パターンをプラグイン登録表に適用する。
export async function initializePlugins(
  registry: AppPluginRegistry,
  signal: AbortSignal,
): Promise<AppPluginRegistry> {
  try {
    await registry.initialize();
    signal.throwIfAborted();
    return registry;
  } catch (error) {
    try {
      await registry.dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Plugin initialization and cleanup failed',
      );
    }
    throw error;
  }
}
// 【補足】MCP マネージャーの初期化（ユーザー設定の MCP サーバーへの接続など）。失敗時は manager を破棄する。
// `Parameters<McpManager['init']>[0]` は「McpManager.init の第 1 引数の型」を取り出すユーティリティ型。
export async function initializeMcp(
  manager: McpManager,
  input: Parameters<McpManager['init']>[0],
): Promise<McpManager> {
  try {
    await manager.init(input);
    return manager;
  } catch (error) {
    try {
      await manager.dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'MCP initialization and cleanup failed',
      );
    }
    throw error;
  }
}

