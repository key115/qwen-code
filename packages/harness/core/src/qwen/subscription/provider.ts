/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen 会員アカウント用の ModelProvider（推論リクエストを送る主体）を組み立て、
// カスタムプロバイダーの「組み立て関数（composer）」として登録する。
// - settings.providers に 'qwen-subscription' エントリがあると、core/src/provider/impl/customProviderComposers.ts の
//   仕組みがここで登録した composeQwenSubscriptionProvider() を呼んでプロバイダーを作る。
// - 認証ヘッダーのトークンは settings ではなく QwenSubscriptionSession（session.ts）から動的に取得する。
//   core/src/client/pipeline/valve/bearerValve.ts が getBearerAsync()/refreshBearer() を呼ぶ。
// - ファイル末尾で registerQwenSubscriptionProviderComposer() を実行しているため、
//   このモジュールが import された時点で登録が行われる（副作用 import）。

import { CustomClientImpl } from '../../client/customClientImpl.js';
import type { Model } from '../../provider/model/model.js';
import type { ModelProvider } from '../../provider/modelProvider.js';
import { CustomModelProvider } from '../../provider/impl/customModelProvider.js';
import {
  registerCustomProviderComposer,
  type ComposeCustomProviderContext,
} from '../../provider/impl/customProviderComposers.js';
import { CustomProviderConfig } from '../../provider/impl/customProviderConfig.js';
import { OPENAI_CHAT_COMPLETIONS } from '../../provider/transport/modelProtocol.js';
import {
  orderSubscriptionModels,
  qwenSubscriptionModel,
} from './models.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
} from './oauth-config.js';
import { QwenSubscriptionSession } from './session.js';

/**
 * Endpoint/auth binding for the membership provider. The bearer token is a
 * rotating credential owned by the session rather than a settings key; the
 * catalog itself is the model list persisted in `settings.providers`.
 *
 * 日本語
 * 会員プロバイダーのエンドポイントと認証の紐付け。ベアラートークンは settings のキーではなく、
 * セッションが所有するローテーションする資格情報である。モデルカタログ自体は
 * `settings.providers` に永続化されたモデル一覧。
 */
export class QwenSubscriptionProviderConfig extends CustomProviderConfig {
  private readonly session: QwenSubscriptionSession;

  constructor(options: {
    models: readonly Model[];
    session?: QwenSubscriptionSession;
    baseUrl?: string;
  }) {
    super({
      providerId: QWEN_SUBSCRIPTION_PROVIDER_ID,
      baseUrl: options.baseUrl ?? QWEN_SUBSCRIPTION_BASE_URL,
      models: options.models,
      protocol: OPENAI_CHAT_COMPLETIONS,
    });
    this.session = options.session ?? new QwenSubscriptionSession();
  }

  // 【補足】リクエスト送信前に呼ばれ、有効なアクセストークンを返す（期限切れ間近ならセッション側で更新される）。
  async getBearerAsync(): Promise<string | undefined> {
    return this.session.getAccessToken();
  }

  // 【補足】サーバーが 401 でトークンを拒否したときに呼ばれる。拒否されたトークンを渡し、
  // それと同じトークンを再び返さないよう強制リフレッシュさせる。
  async refreshBearer(rejectedToken?: string): Promise<string | undefined> {
    return this.session.getAccessToken(undefined, rejectedToken);
  }
}

interface SubscriptionProviderSettings {
  readonly baseUrl: string;
  readonly models: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// 【補足】settings.providers エントリの value（unknown）から baseUrl とモデル ID 一覧を取り出す。
// baseUrl が空なら固定ゲートウェイ、モデルが 0 件なら undefined（プロバイダーを作らない）。
// `[...new Set(ids)]` は順序を保った重複排除の慣用句。
function readSubscriptionProviderSettings(
  value: unknown,
): SubscriptionProviderSettings | undefined {
  if (!isRecord(value)) return undefined;
  const baseUrl =
    readString(value['baseUrl'])?.trim() || QWEN_SUBSCRIPTION_BASE_URL;
  const rawModels = Array.isArray(value['models']) ? value['models'] : [];
  const ids: string[] = [];
  for (const item of rawModels) {
    if (!isRecord(item)) continue;
    const id = readString(item['model'])?.trim();
    if (id) ids.push(id);
  }
  if (ids.length === 0) return undefined;
  return { baseUrl, models: [...new Set(ids)] };
}

/**
 * Composes the account provider from its reserved settings entry. Without a
 * stored login nothing is built, so the entry never lists unusable models;
 * the catalog is the persisted list (refreshed by an explicit sign-in).
 *
 * 日本語
 * 予約済みの settings エントリからアカウント用プロバイダーを組み立てる。保存済みのログインがなければ
 * 何も作らないため、使えないモデルが一覧に出ることはない。カタログは永続化された一覧
 * （明示的なサインインで更新される）。
 * 【補足】session 引数は省略時に新規作成される（既定引数）。テストではモックのセッションを渡せる。
 */
export function composeQwenSubscriptionProvider(
  context: ComposeCustomProviderContext,
  session: QwenSubscriptionSession = new QwenSubscriptionSession(),
): ModelProvider | undefined {
  const settings = readSubscriptionProviderSettings(context.value);
  if (!settings || !session.isSignedIn()) return undefined;
  const config = new QwenSubscriptionProviderConfig({
    baseUrl: settings.baseUrl,
    models: orderSubscriptionModels(settings.models).map(qwenSubscriptionModel),
    session,
  });
  return new CustomModelProvider({
    transportManager: context.transportManager,
    config,
    client: new CustomClientImpl({ customProviderConfig: config }),
    settingsService: context.settingsService,
    scope: context.scope,
    cwd: context.cwd,
  });
}

// 【補足】プロバイダー ID 'qwen-subscription' に対する組み立て関数を登録する。
export function registerQwenSubscriptionProviderComposer(): void {
  registerCustomProviderComposer(
    QWEN_SUBSCRIPTION_PROVIDER_ID,
    (context) => composeQwenSubscriptionProvider(context),
  );
}

// 【補足】モジュール読み込み時に 1 回実行される登録処理（Java の static 初期化ブロックに近い）。
registerQwenSubscriptionProviderComposer();
