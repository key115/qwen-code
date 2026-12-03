/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ApiKeyResolver } from '../../auth/apiKeyResolver.js';
import type { BearerResolver } from '../../auth/bearerResolver.js';
import { INFERENCE } from '../../client/endpoint/endpoint.js';
import type { EndpointResolver } from '../../client/endpoint/endpointResolver.js';
import { buildCustomOutboundPipeline } from '../../client/pipeline/outboundPipelineFactory.js';
import { CustomRequest } from '../../client/request/customRequest.js';

// 【補足】このファイルの役割: カスタムプロバイダー（第三者 LLM サービス）への HTTP リクエストを、
// 共通の送信パイプライン（client/pipeline/outboundPipelineFactory.ts の buildCustomOutboundPipeline）経由で送る。
// fetch() と似た引数（url, RequestInit）を受け取り Response を返すので、各プロバイダーアダプターは fetch の
// 代わりに使える。パイプラインを通すことでタイムアウト・再試行などの共通処理を受けられる一方、
// 自社サービス向けの認証ヘッダー等は一切付けない（第三者に資格情報を漏らさないため）。
// 呼び出し元の例: permissions/permission-modes/auto/auto-classifier.ts、judgment/typesafe.ts。

// 【補足】オプションは streamResponse の値で 2 通りに分かれる判別可能ユニオン:
// - ストリーミング（streamResponse: true）: 最初のデータまでのタイムアウトとデータ間の無通信タイムアウト
// - 非ストリーミング: リクエスト全体のタイムアウトと本文受信中の無通信タイムアウト
// singleAttempt=true なら自動再試行しない。

interface CustomProviderRequestOptionsBase {
  operation: string;
  requestId: string;
  singleAttempt?: boolean;
}

export type CustomProviderRequestOptions =
  | (CustomProviderRequestOptionsBase & {
      streamResponse: true;
      firstPayloadTimeoutMs: number;
      streamIdleTimeoutMs?: number;
    })
  | (CustomProviderRequestOptionsBase & {
      streamResponse?: false;
      requestTimeoutMs: number;
      bodyIdleTimeoutMs?: number;
    });

// 目标由调用方给定的绝对 URL 承载，管线不需要解析链，也不附加任何首方凭证。
// （訳）送信先は呼び出し側が渡す絶対 URL が表すので、パイプラインはエンドポイント解決の連鎖を必要とせず、
// 自社（first-party）の資格情報も一切付けない。
// 【補足】そのため、エンドポイント解決・Bearer トークン・API キーの各リゾルバーには「常に何も返さない」ダミーを渡す。
const ABSOLUTE_URL_ONLY: EndpointResolver = {
  resolve: () => Promise.resolve(undefined),
};
const NO_BEARER: BearerResolver = { getBearer: () => undefined };
const NO_API_KEY: ApiKeyResolver = { getApiKey: () => undefined };

// 【補足】fetch の HeadersInit は「[名前, 値] の配列」「Headers オブジェクト」「普通のオブジェクト」の 3 形式を
// 取りうるので、どれでも単純な { 名前: 値 } のオブジェクトに変換する。
function toHeaderRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) record[name] = value;
    return record;
  }
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, name) => {
      record[name] = value;
    });
    return record;
  }
  return { ...(headers as Record<string, string>) };
}

/**
 * Sends a third-party provider request through the shared outbound pipeline.
 *
 * The destination is the URL the caller already resolved, so no endpoint
 * election applies, and no client identity, trace or bearer credential is
 * injected: a third-party host must receive exactly the headers the provider
 * adapter built. HTTP statuses are surfaced to the adapter unchanged.
 *
 * 日本語
 * 第三者プロバイダーへのリクエストを、共有の送信パイプライン経由で送る。
 * 送信先は呼び出し側が既に解決した URL なので、エンドポイントの選択は行わない。また、クライアント識別情報・
 * トレース情報・Bearer 資格情報も注入しない。第三者のホストは、プロバイダーアダプターが組み立てたヘッダーだけを
 * 正確に受け取らなければならない。HTTP ステータスは変更せずにそのままアダプターへ返す。
 *
 * 【補足】処理の流れ: RequestInit を CustomRequest に詰め替え（未指定の項目は `...(cond ? {} : {...})` で省く）
 * → パイプラインを組み立てて execute() → 生の Response を返す。応答が得られなければ例外。
 * 4xx/5xx でも例外にせず Response を返すので、ステータスの扱いは呼び出し側の責任。
 */
export async function customProviderRequest(
  url: string,
  init: RequestInit,
  options: CustomProviderRequestOptions,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  const request = new CustomRequest({
    operation: options.operation,
    requestId: options.requestId,
    endpointType: INFERENCE,
    url,
    method: (init.method ?? 'GET').toUpperCase(),
    headers: toHeaderRecord(init.headers),
    ...(init.body === null || init.body === undefined
      ? {}
      : { body: init.body }),
    ...(signal === undefined ? {} : { signal }),
    ...(init.redirect === undefined ? {} : { redirect: init.redirect }),
    streamResponse: options.streamResponse === true,
    requireBearer: false,
    requireApiKey: false,
    ...(options.streamResponse
      ? {
          firstPayloadTimeoutMs: options.firstPayloadTimeoutMs,
          ...(options.streamIdleTimeoutMs !== undefined &&
          options.streamIdleTimeoutMs > 0
            ? { bodyIdleTimeoutMs: options.streamIdleTimeoutMs }
            : {}),
        }
      : {
          requestTimeoutMs: options.requestTimeoutMs,
          bodyIdleTimeoutMs: options.bodyIdleTimeoutMs,
        }),
    // 单次尝试：非幂等请求不得在无法确认对端未执行时自动重放。
    // （訳）1 回だけ試行する: 冪等でないリクエストは、相手側で未実行だと確認できない限り自動で再送してはならない。
    ...(options.singleAttempt ? { maxAttempts: 1 } : {}),
  });

  const pipeline = buildCustomOutboundPipeline({
    endpointResolver: ABSOLUTE_URL_ONLY,
    bearerResolver: NO_BEARER,
    apiKeyResolver: NO_API_KEY,
  });
  const response = (await pipeline.execute(request)).raw;
  if (!response) {
    throw new Error(
      `${options.operation}: no response from ${new URL(url).host}`,
    );
  }
  return response;
}
