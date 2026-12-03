/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CustomClient の実装。1 つのカスタムプロバイダー設定（エンドポイント・資格情報・
// タイムアウト）に固定で結び付いたクライアントを作る。
// 生成元: provider/impl/customModelProviderFactory.ts、provider/impl/modelProviderManager.ts、qwen/subscription/provider.ts
// （いずれも `new CustomClientImpl({ customProviderConfig: config })`）。
import type { CustomProviderConfig } from '../provider/impl/customProviderConfig.js';
import type { CustomApi } from './api/custom.js';
import { CustomApiImpl } from './impl/custom.js';
import { buildCustomOutboundPipeline } from './pipeline/outboundPipelineFactory.js';
import type { CustomClient } from './customClient.js';

export interface CreateCustomClientImplOptions {
  readonly customProviderConfig: CustomProviderConfig;
}

// 【補足】コンストラクタで送信パイプライン（outbound pipeline）を組み立てる。パイプラインは「バルブ（valve）」を
// 連ねた構造で、エンドポイント解決・Bearer トークン付与・API キー付与などを順に適用してから送信する
// （client/pipeline/outboundPipelineFactory.ts の buildCustomOutboundPipeline()）。
// CustomProviderConfig 自体が EndpointResolver / BearerResolver / ApiKeyResolver を実装しているので、同じ設定オブジェクトを 3 か所に渡している。
// タイムアウト:
// - firstPayloadTimeoutMs: 最初のデータが届くまでの制限時間
// - streamIdleTimeoutMs: ストリームが無通信になってからの制限時間（正の値のときだけ bodyIdleTimeoutMs として設定。
//   条件付きスプレッド `...(cond ? {...} : {})` は、条件を満たすときだけプロパティを追加する定番の書き方）
// - resetTimeoutOnStreamActivity: データを受信するたびにタイマーをリセットする
/** One custom provider's client: a fixed endpoint/credential binding plus its API facade. （1 つのカスタムプロバイダー用クライアント。固定のエンドポイント・資格情報の組と、その API ファサードを持つ） */
export class CustomClientImpl implements CustomClient {
  readonly api: CustomApi;

  constructor(options: CreateCustomClientImplOptions) {
    const { firstPayloadTimeoutMs, streamIdleTimeoutMs } =
      options.customProviderConfig;
    this.api = new CustomApiImpl(
      buildCustomOutboundPipeline({
        endpointResolver: options.customProviderConfig,
        bearerResolver: options.customProviderConfig,
        apiKeyResolver: options.customProviderConfig,
        streamTimeouts: {
          firstPayloadTimeoutMs,
          ...(streamIdleTimeoutMs !== undefined && streamIdleTimeoutMs > 0
            ? { bodyIdleTimeoutMs: streamIdleTimeoutMs }
            : {}),
          resetTimeoutOnStreamActivity: true,
        },
      }),
    );
  }
}
