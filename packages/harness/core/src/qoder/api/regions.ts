/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder アカウントのリージョン（global / cn）と、リージョンごとの接続先 URL、
// OAuth クライアント ID やゲートウェイ用の固定値、上書き用の環境変数名を定義する。
// 主な利用者: qoderClientFactory.ts（リージョン・ゲートウェイ URL の決定）、oauth-client.ts / auth-service.ts（OAuth の接続先）、
// attributionValve.ts（QODER_CLIENT_TYPE）、impl/inference/*（QODER_AGENT_ID / QODER_SESSION_TYPE）。

import { BRAND_ENV_PREFIX } from '../../config/brand.js';

/**
 * Qoder account region. One binary can connect to either account region; the
 * region selects both the OAuth hosts and the inference gateway.
 *
 * 日本語
 * Qoder アカウントのリージョン。1 つのバイナリでどちらのリージョンにも接続でき、
 * リージョンによって OAuth のホストと推論ゲートウェイの両方が決まる。
 * 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列 'global' か 'cn'。
 */
export type QoderAccountRegion = 'global' | 'cn';

export interface QoderRegionEndpoints {
  /** Website hosting the browser authorization page. （ブラウザでの認可ページを提供する Web サイト。） */
  readonly websiteBaseUrl: string;
  /** Host serving device token, userinfo, and refresh endpoints. （デバイストークン・ユーザー情報・トークン更新のエンドポイントを提供するホスト。） */
  readonly openApiBaseUrl: string;
  /** Production gateway origin for model catalog and Responses inference. （モデルカタログと Responses 推論に使う本番ゲートウェイのオリジン。） */
  readonly gatewayBaseUrl: string;
}

export const QODER_ACCOUNT_REGIONS: readonly QoderAccountRegion[] = [
  'global',
  'cn',
];

/** Public CLI OAuth client id; both regions accept it. （CLI 用の公開 OAuth クライアント ID。どちらのリージョンでも受け付けられる。） */
// 【補足】公開クライアント（public client）なのでシークレットではなく、ソースに直書きしてよい値。
export const QODER_CLIENT_ID = 'ecaf4a7a-5e5b-4659-9a95-7a1570012a41';

/** Query value required by the Responses gateway. （Responses ゲートウェイが要求するクエリパラメーター AgentId の値。） */
export const QODER_AGENT_ID = 'agent_common';

/** Product attribution header value for the qcode scene. （qcode シーン用の製品帰属ヘッダー（Cosy-ClientType）の値。） */
export const QODER_CLIENT_TYPE = '13';

/** Billing scene carried in Responses metadata. （Responses の metadata.session_type に載せる課金シーン。） */
export const QODER_SESSION_TYPE = 'qcode';

export const QODER_REGION_ENDPOINTS: Readonly<
  Record<QoderAccountRegion, QoderRegionEndpoints>
> = {
  global: {
    websiteBaseUrl: 'https://qoder.com',
    openApiBaseUrl: 'https://openapi.qoder.sh',
    gatewayBaseUrl: 'https://api2.qoder.sh/qsvr',
  },
  cn: {
    websiteBaseUrl: 'https://qoder.cn',
    openApiBaseUrl: 'https://openapi.qoder.com.cn',
    gatewayBaseUrl: 'https://gateway.qoder.com.cn/qsvr',
  },
};

/**
 * Qwen Code environment names. These are deliberately independent
 * of any product brand prefix so this module never reads QODER_* names.
 *
 * 日本語
 * Qwen Code 用の環境変数名。製品ブランドの接頭辞とは意図的に独立させ、このモジュールが QODER_* という名前を読まないようにしている。
 */
const QWEN_QODER_ENV_PREFIX = 'QWEN_QODER_';

/** Account region selector: `global` or `cn`. （アカウントリージョンの選択: `global` または `cn`。） */
// 【補足】以下は各接続先 URL と OAuth クライアント ID を上書きする環境変数名（例: QWEN_QODER_GATEWAY_BASE_URL）。
export const QODER_ENV_ACCOUNT_REGION = `${QWEN_QODER_ENV_PREFIX}REGION`;
export const QODER_ENV_AUTH_BASE_URL = `${QWEN_QODER_ENV_PREFIX}AUTH_BASE_URL`;
export const QODER_ENV_OPENAPI_BASE_URL = `${QWEN_QODER_ENV_PREFIX}OPENAPI_BASE_URL`;
export const QODER_ENV_GATEWAY_BASE_URL = `${QWEN_QODER_ENV_PREFIX}GATEWAY_BASE_URL`;
export const QODER_ENV_OAUTH_CLIENT_ID = `${QWEN_QODER_ENV_PREFIX}CLIENT_ID`;

// 【補足】戻り値型 `value is QoderAccountRegion` は型ガード（type guard）。true を返した後の分岐では、
// コンパイラが value を QoderAccountRegion 型として扱う（Java の instanceof パターンマッチに近い）。
export function isQoderAccountRegion(
  value: unknown,
): value is QoderAccountRegion {
  return (QODER_ACCOUNT_REGIONS as readonly unknown[]).includes(value);
}

/**
 * Effective account region: explicit env override, then the build's home site.
 * Account region is independent from the transport region (US/SG/JP) used by
 * other stacks.
 *
 * 日本語
 * 実際に使うアカウントリージョン: 環境変数での明示指定を優先し、無ければビルドの本拠地サイトを使う。
 * アカウントリージョンは、他のスタックが使う通信リージョン（US/SG/JP）とは別物。
 * 【補足】ビルドのブランド接頭辞が 'QODERCN_'（中国版ビルド）なら 'cn'、それ以外は 'global' になる。
 */
export function resolveQoderAccountRegion(
  env: NodeJS.ProcessEnv = process.env,
): QoderAccountRegion {
  const explicit = env[QODER_ENV_ACCOUNT_REGION]?.trim().toLowerCase();
  if (isQoderAccountRegion(explicit)) {
    return explicit;
  }
  return BRAND_ENV_PREFIX === 'QODERCN_' ? 'cn' : 'global';
}

// 【補足】OAuth クライアント ID を返す。環境変数 QWEN_QODER_CLIENT_ID が空でなければそれを使う。
export function resolveQoderClientId(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[QODER_ENV_OAUTH_CLIENT_ID]?.trim();
  return override || QODER_CLIENT_ID;
}

/**
 * Region endpoints with optional local overrides. Overrides exist so
 * deployments can point at their own gateway without changing code.
 *
 * 日本語
 * ローカルでの上書きを反映したリージョンの接続先。上書きの仕組みがあるのは、
 * コードを変えずに独自のゲートウェイへ向けられるようにするため。
 */
export function resolveQoderRegionEndpoints(
  region: QoderAccountRegion,
  env: NodeJS.ProcessEnv = process.env,
): QoderRegionEndpoints {
  const defaults = QODER_REGION_ENDPOINTS[region];
  return {
    websiteBaseUrl: normalizeBaseUrl(
      env[QODER_ENV_AUTH_BASE_URL]?.trim(),
      defaults.websiteBaseUrl,
    ),
    openApiBaseUrl: normalizeBaseUrl(
      env[QODER_ENV_OPENAPI_BASE_URL]?.trim(),
      defaults.openApiBaseUrl,
    ),
    gatewayBaseUrl: normalizeBaseUrl(
      env[QODER_ENV_GATEWAY_BASE_URL]?.trim(),
      defaults.gatewayBaseUrl,
    ),
  };
}

// 【補足】上書き値（空なら既定値）を使い、末尾のスラッシュを取り除いてパス連結時の `//` を防ぐ。
function normalizeBaseUrl(
  override: string | undefined,
  fallback: string,
): string {
  return (override || fallback).replace(/\/+$/, '');
}
