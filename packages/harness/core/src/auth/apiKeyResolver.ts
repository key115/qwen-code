/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: API キー方式で認証するリクエストに、静的な API キーを供給するための
// 読み取り専用インターフェース。実装は provider/impl/customProviderConfig.ts、qoder/index.ts など。
// 利用側は client/pipeline/valve/apiKeyValve.ts（リクエストにヘッダーを付ける「バルブ」）や
// provider/custom/request.ts。Bearer トークン方式は同じディレクトリの bearerResolver.ts を参照。
/** Supplies the static API-key credential for requests that authenticate by key. （キーで認証するリクエスト向けに、静的な API キーの資格情報を供給する） */
export interface ApiKeyResolver {
  /** 当前应携带的 API key；不采用该鉴权方式或未配置时返回 undefined。 （現在付与すべき API キー。この認証方式を使わない、または未設定の場合は undefined を返す。※原文は中国語） */
  getApiKey(): string | undefined;
  /** 承载 API key 的请求头；缺省为 x-api-key。 （API キーを載せるリクエストヘッダー名。省略時は x-api-key。x-goog-api-key は Gemini API 用。※原文は中国語） */
  getApiKeyHeader?(): 'x-api-key' | 'x-goog-api-key';
}
