/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Custom Provider 用の出站パイプラインを組み立てるファクトリー関数 buildCustomOutboundPipeline()。
// 呼び出し元: packages/harness/core/src/client/customClientImpl.ts（推論 API 用。設定の stream タイムアウトを渡す）、
// packages/harness/core/src/provider/custom/request.ts の customProviderRequest()（絶対 URL・認証なしの汎用送信）。
import { HttpTransport } from '../transport/httpTransport.js';
import { CustomResponse } from '../response/customResponse.js';
import type { EndpointResolver } from '../endpoint/endpointResolver.js';
import type { ApiKeyResolver } from '../../auth/apiKeyResolver.js';
import type { BearerResolver } from '../../auth/bearerResolver.js';
import { CustomOutboundPipeline } from './customOutboundPipeline.js';
import { ApiKeyValve } from './valve/apiKeyValve.js';
import { BearerValve } from './valve/bearerValve.js';
import { EndpointValve } from './valve/endpointValve.js';
import { ProxyValve } from './valve/proxyValve.js';
import type { ProxyInstance } from '../proxy/proxyInstance.js';
import { ResilienceValve, type StreamTimeouts } from './valve/resilienceValve.js';
import { RetryValve } from './valve/retryValve.js';
import { TransportValve } from './valve/transportValve.js';

// 【補足】パイプライン組み立てに必要な依存一式。proxyInstance は省略可能（省略時はプロキシ設定をしない）。
export interface CreateCustomOutboundPipelineOptions {
  readonly endpointResolver: EndpointResolver;
  readonly bearerResolver: BearerResolver;
  readonly apiKeyResolver: ApiKeyResolver;
  readonly proxyInstance?: ProxyInstance;
  /** 该管线上流式请求的预算；省略时沿用 SSE 预设。 （このパイプライン上のストリーミングリクエスト用の時間予算。省略時は SSE プリセットを使う。） */
  readonly streamTimeouts?: StreamTimeouts;
}

/**
 * 装配 Custom Provider 的出站管线。
 *
 * 链序：resilience → endpoint → auth → proxy → retry → transport，前段与产品栈的
 * 相对顺序一致：预算先落定，端点解析与下游各级都能读到已确定的幂等性、
 * 重试额度与超时。
 *
 * retry 紧邻 transport，所以一次重发只重走传输层：目标地址与凭据保持上游
 * 各阀留下的样子，重发始终发往同一个端点。
 *
 * 日本語
 * Custom Provider の出站パイプラインを組み立てる。
 *
 * 連鎖の順序: resilience → endpoint → auth → proxy → retry → transport。前半は製品スタックと同じ相対順序で、
 * まず予算（タイムアウト・試行回数）を確定させるので、端点解決や下流の各段は確定済みの冪等性・
 * リトライ回数・タイムアウトを読める。
 *
 * retry は transport の直前にあるため、1 回の再送は転送層だけをやり直す: 宛先アドレスと資格情報は
 * 上流の各バルブが設定したままとなり、再送は常に同じ端点へ送られる。
 * 【補足】auth は bearer → api-key の 2 段。BearerValve の 401 リフレッシュでは後続（api-key 以降）が再実行される。
 * IpValve はこの連鎖に含まれていない。
 */
export function buildCustomOutboundPipeline(
  options: CreateCustomOutboundPipelineOptions,
): CustomOutboundPipeline {
  const pipeline = new CustomOutboundPipeline(CustomResponse.initial);
  pipeline.append('resilience', new ResilienceValve(options.streamTimeouts));
  pipeline.append('endpoint', new EndpointValve(options.endpointResolver));
  pipeline.append('bearer', new BearerValve(options.bearerResolver));
  pipeline.append('api-key', new ApiKeyValve(options.apiKeyResolver));
  pipeline.append('proxy', new ProxyValve(options.proxyInstance));
  pipeline.append('retry', new RetryValve());
  pipeline.append(
    'transport',
    new TransportValve({ http: new HttpTransport() }),
  );
  return pipeline;
}
