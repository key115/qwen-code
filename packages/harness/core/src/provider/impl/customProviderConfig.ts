/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ApiKeyResolver } from '../../auth/apiKeyResolver.js';
import type { BearerResolver } from '../../auth/bearerResolver.js';
import type { CustomProviderRoutingPurpose } from '../custom/types.js';
import type {
  ResolvedEndpoint,
  EndpointResolver,
} from '../../client/index.js';
import {
  CUSTOM_PROVIDER,
  INFERENCE,
  PUBLIC,
  type EndpointType,
} from '../../client/endpoint/endpoint.js';
import { runLogger } from '../../utils/runLogger.js';
import type { Model } from '../model/model.js';
import type { ModelCacheControl } from '../modelStreamRequest.js';
import {
  GOOGLE_GEMINI,
  OPENAI_RESPONSES,
  type ModelProtocol,
} from '../transport/modelProtocol.js';

// 【補足】このファイルの役割: カスタムプロバイダー 1 件分の不変（immutable）な実行時設定を保持するクラス。
// - 接続先 URL・API キー・認証方式・モデル一覧・通信プロトコル・タイムアウト・routing 表・キャッシュ方針を持つ。
// - 同時に HTTP クライアント層（client/customClientImpl.ts）向けのインターフェース EndpointResolver /
//   BearerResolver / ApiKeyResolver を実装し、「どの URL に、どの認証ヘッダーで送るか」を答える。
// - 生成元: customModelProviderFactory.ts の customProviderConfigFromRuntime()。
// - API キーを含むため、このオブジェクトをログに出してはならない。

/** v1、v1beta、v1beta1、v1alpha 等版本段；带版本时不再补默认值。 */
// （上の中国語コメントの訳）v1、v1beta、v1beta1、v1alpha などのバージョン部分。URL に既にバージョンがあれば既定値は補わない。
const API_VERSION_SEGMENT = /\/v\d+(?:[a-z]+\d*)?$/i;

/**
 * Gemini REST 的路径本身不带版本，Google SDK 会用 apiVersion 拼在 baseUrl
 * 后面。这里做同样的事：baseUrl 未指明版本时补 `/v1beta`，已带版本则原样使用。
 *
 * 日本語（上の中国語コメントの訳）
 * Gemini REST のパス自体にはバージョンが含まれず、Google SDK は apiVersion を baseUrl の後ろに連結する。
 * ここでも同じことを行う: baseUrl にバージョンが無ければ `/v1beta` を補い、既にあればそのまま使う。
 * 【補足】例: https://generativelanguage.googleapis.com → https://generativelanguage.googleapis.com/v1beta、
 * https://proxy.example.com/gemini/v1 → そのまま。URL として不正なら元の文字列を返す。
 */
function normalizeGeminiOrigin(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, '');
    if (path !== '' && API_VERSION_SEGMENT.test(path)) return baseUrl;
    url.pathname = path === '' ? '/v1beta' : `${path}/v1beta`;
    return url.toString().replace(/\/$/, '');
  } catch {
    return baseUrl;
  }
}

/** 请求路径是 /responses：以它结尾的完整端点（如 /backend-api/codex/responses）原样使用，其余补到 /v1（不重复）。 */
// （上の中国語コメントの訳）リクエストパスは /responses。それで終わる完全なエンドポイント（例: /backend-api/codex/responses）は
// そのまま使い、それ以外は /v1 を補う（既に /v1 で終わっていれば重複させない）。
// 【補足】OpenAI Responses API 用。例: https://api.openai.com → https://api.openai.com/v1
function normalizeResponsesOrigin(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, '');
    if (path.endsWith('/responses') || path.endsWith('/v1')) return baseUrl;
    url.pathname = `${path}/v1`;
    return url.toString();
  } catch {
    return baseUrl;
  }
}

/**
 * Custom Provider 的长期运行配置，包含凭证，不得写入日志。
 * 端点是静态配置：resolve 仅按协议补默认版本，无解析链。
 *
 * 日本語（上の中国語コメントの訳）
 * カスタムプロバイダーの長期間使われる設定。資格情報を含むので、ログに書いてはならない。
 * エンドポイントは静的な設定: resolve はプロトコルに応じて既定のバージョンを補うだけで、解決チェーン（フェイルオーバー等）は無い。
 */
export class CustomProviderConfig
  implements EndpointResolver, BearerResolver, ApiKeyResolver
{
  readonly providerId: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  // 【補足】認証方式: bearer=`Authorization: Bearer <key>`、api-key=`x-api-key` ヘッダー、
  // google-api-key=`x-goog-api-key` ヘッダー。下の getBearer / getApiKey / getApiKeyHeader で使い分ける。
  readonly authType?: 'bearer' | 'api-key' | 'google-api-key';
  readonly models: readonly Model[];
  readonly protocol: ModelProtocol;
  // 【補足】リクエスト送信から最初の意味のあるデータが届くまでの上限時間（customModelInference.ts で使用）。
  readonly firstPayloadTimeoutMs?: number;
  /** 首个事件之后相邻数据块的最大间隔；缺省不限制。 */
  // （上の中国語コメントの訳）最初のイベント以降、隣り合うデータチャンク間の最大間隔。未指定なら制限なし。
  readonly streamIdleTimeoutMs?: number;
  /** 语义用途 → 模型 id 的路由表；未配置的用途回落主模型。 */
  // （上の中国語コメントの訳）意味上の用途 → モデル ID の routing 表。設定されていない用途は主モデルにフォールバックする。
  readonly routing: Partial<Record<CustomProviderRoutingPurpose, string>>;
  /** model.key → 提示词缓存断点；缺席的模型不发送缓存断点。 */
  // （上の中国語コメントの訳）model.key → プロンプトキャッシュ断点。ここに無いモデルにはキャッシュ断点を送らない。
  readonly promptCache: ReadonlyMap<string, ModelCacheControl>;

  constructor(options: {
    providerId: string;
    baseUrl: string;
    apiKey?: string;
    authType?: 'bearer' | 'api-key' | 'google-api-key';
    models: readonly Model[];
    protocol: ModelProtocol;
    firstPayloadTimeoutMs?: number;
    streamIdleTimeoutMs?: number;
    routing?: Partial<Record<CustomProviderRoutingPurpose, string>>;
    promptCache?: ReadonlyMap<string, ModelCacheControl>;
  }) {
    this.providerId = options.providerId;
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.authType = options.authType;
    this.models = options.models;
    this.protocol = options.protocol;
    this.firstPayloadTimeoutMs = options.firstPayloadTimeoutMs;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs;
    this.routing = options.routing ?? {};
    this.promptCache = options.promptCache ?? new Map();
  }

  /**
   * BearerResolver 读面：bearer 鉴权时携带 apiKey，其余鉴权方式不产生 token。
   *
   * 日本語（上の中国語コメントの訳）
   * BearerResolver の読み取り口: bearer 認証のときは apiKey を返し、他の認証方式ではトークンを返さない。
   * 【補足】authType が未指定（undefined）の場合も undefined を返す（bearer 扱いにはならない）。
   */
  getBearer(): string | undefined {
    return this.authType !== 'bearer' ? undefined : this.apiKey;
  }

  /**
   * ApiKeyResolver 读面：api-key 鉴权时携带 apiKey，其余鉴权方式不产生 key。
   *
   * 日本語（上の中国語コメントの訳）
   * ApiKeyResolver の読み取り口: api-key 認証（google-api-key を含む）のときは apiKey を返し、他の方式ではキーを返さない。
   */
  getApiKey(): string | undefined {
    return this.authType === 'api-key' || this.authType === 'google-api-key'
      ? this.apiKey
      : undefined;
  }

  /** Gemini keys travel in x-goog-api-key instead of x-api-key. （Gemini のキーは x-api-key ではなく x-goog-api-key ヘッダーで送る） */
  getApiKeyHeader(): 'x-api-key' | 'x-goog-api-key' {
    return this.authType === 'google-api-key'
      ? 'x-goog-api-key'
      : 'x-api-key';
  }

  // 【補足】EndpointResolver の実装。HTTP クライアントが送信先を決めるときに呼ぶ。プロトコルに応じて URL を正規化し、
  // 失敗報告（report）を受けたら「エンドポイントは 1 つだけでフェイルオーバーできない」旨を警告する。
  resolve(endpointType: EndpointType): Promise<ResolvedEndpoint | undefined> {
    // Custom Provider 只提供推理端点能力，其余端点类型无法解析。
    // （上の中国語コメントの訳）カスタムプロバイダーが提供するのは推論エンドポイントだけで、他の種類のエンドポイントは解決できない。
    if (endpointType !== INFERENCE) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      origin:
        this.protocol === GOOGLE_GEMINI
          ? normalizeGeminiOrigin(this.baseUrl)
          : this.protocol === OPENAI_RESPONSES
            ? normalizeResponsesOrigin(this.baseUrl)
            : this.baseUrl,
      type: endpointType,
      scope: PUBLIC,
      source: CUSTOM_PROVIDER,
      report: (options) => {
        if (options.outcome === 'failure') {
          runLogger.warn(
            '[custom-provider] Fixed endpoint request failed; only one endpoint can be configured; endpoint failover is not supported.',
          );
        }
      },
    });
  }
}
