/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder クライアントを組み立てるファクトリー関数 createQoderClient()。
// リージョン決定 → 資格情報ストア → トークン供給元 → 出站パイプライン → 各 API 実装、の順に部品を作って結線する
// （DI コンテナを使わない手書きの依存性注入）。
// 呼び出し元: packages/harness/cli/src/auth/authPlugin.ts、packages/harness/cli/src/auth/qoderProviders.ts。
// オプションはほぼすべてテスト用の差し替え口で、本番では引数なし（または region だけ）で呼ばれる。

import { randomUUID } from 'node:crypto';

import type { Transport } from '../../../client/transport/transport.js';
import { getVersionSync } from '../../../utils/version.js';
import type { QoderAccountRegion } from '../regions.js';
import {
  resolveQoderAccountRegion,
  resolveQoderRegionEndpoints,
} from '../regions.js';
import {
  QoderCredentialStore,
  type QoderCredentialStoreOptions,
} from '../credential-store.js';
import { QoderTokenManager } from '../token-manager.js';
import type { QoderApi } from './api/qoder.js';
import { QoderAuthApiImpl } from './impl/auth/auth.js';
import { QoderInferenceApiImpl } from './impl/inference/inference.js';
import { QoderModelsApiImpl } from './impl/models/models.js';
import { buildQoderOutboundPipeline } from './pipeline/outboundPipelineFactory.js';
import type { QoderTokenProvider } from './pipeline/valve/authValve.js';
import type { QoderClient } from './qoderClient.js';
import { QoderClientImpl } from './qoderClientImpl.js';

export interface CreateQoderClientOptions {
  /** Defaults to the build's account region, overridable via env. （省略時はビルドに設定されたアカウントリージョン。環境変数で上書き可能。） */
  readonly region?: QoderAccountRegion;
  readonly credentialStore?: QoderCredentialStore;
  readonly credentialStoreOptions?: QoderCredentialStoreOptions;
  /** Production token source; when omitted a manager is created from the store. （本番用のトークン供給元。省略時は資格情報ストアからマネージャーを作る。） */
  readonly tokenManager?: QoderTokenManager;
  /** Structural override for the pipeline's bearer source (tests/embedders). （パイプラインが使う Bearer トークン供給元の差し替え。テストや組み込み利用者向け。） */
  readonly tokenProvider?: QoderTokenProvider;
  readonly fetchImpl?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly clientId?: string;
  readonly requestTimeoutMs?: number;
  readonly gatewayBaseUrl?: string;
  readonly clientVersion?: string;
  readonly generateId?: () => string;
  /** Wire transport override; production and tests both go through the pipeline. （実通信トランスポートの差し替え。本番もテストも同じパイプラインを通る。） */
  readonly transport?: Transport;
}

/**
 * Compose a Qoder client for builds that talk to the Qoder gateway directly:
 * account login, qcode model catalog, and Responses inference share one
 * outbound pipeline.
 *
 * 日本語
 * Qoder ゲートウェイと直接通信するビルド向けに Qoder クライアントを組み立てる。
 * アカウントログイン・qcode モデルカタログ・Responses 推論の 3 つが 1 本の出站パイプラインを共有する。
 */
export function createQoderClient(
  options: CreateQoderClientOptions = {},
): QoderClient {
  // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う（Java の Objects.requireNonNullElse に近い）。
  const env = options.env ?? process.env;
  const region = options.region ?? resolveQoderAccountRegion(env);
  const credentials =
    options.credentialStore ??
    new QoderCredentialStore({
      ...options.credentialStoreOptions,
      ...(options.now ? { now: options.now } : {}),
    });
  // 【補足】トークン供給元の優先順位: 明示の tokenManager → 構造的な tokenProvider → リージョン用に新規作成。
  // 同じ tokenProvider を認証 API（ログイン後の invalidate 用）とパイプライン（Bearer 付与用）の両方に渡すのが重要。
  const tokenProvider =
    options.tokenManager ??
    options.tokenProvider ??
    QoderTokenManager.forRegion(region, {
      credentialStore: credentials,
      ...(options.now ? { now: options.now } : {}),
    });
  const clientVersion = options.clientVersion ?? getVersionSync() ?? 'dev';
  // 【補足】末尾のスラッシュを取り除き、後でパスを連結したときに `//` にならないようにする。
  const gatewayBaseUrl = (
    options.gatewayBaseUrl ??
    resolveQoderRegionEndpoints(region, env).gatewayBaseUrl
  ).replace(/\/+$/, '');
  const generateId = options.generateId ?? randomUUID;
  const pipeline = buildQoderOutboundPipeline({
    tokenProvider,
    attribution: {
      clientVersion,
      generateId,
    },
    ...(options.transport ? { transport: options.transport } : {}),
  });

  // 【補足】`...(cond ? { key: value } : {})` は「値があるときだけプロパティを含める」書き方。
  // `key: undefined` を明示的に渡さないことで、受け取り側の `??` によるデフォルト値処理やスプレッドでの上書きを崩さない。
  const api: QoderApi = {
    auth: new QoderAuthApiImpl({
      region,
      credentialStore: credentials,
      tokenProvider,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.clientId ? { clientId: options.clientId } : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    }),
    models: new QoderModelsApiImpl(pipeline, { gatewayBaseUrl }),
    inference: new QoderInferenceApiImpl(pipeline, {
      gatewayBaseUrl,
      generateId,
    }),
  };

  return new QoderClientImpl(api, tokenProvider);
}
