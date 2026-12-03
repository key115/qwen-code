/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: client モジュール（出站 HTTP クライアント層）の公開窓口（barrel ファイル）。
// 外部からはここ経由で CustomClientImpl・出站パイプライン・リクエスト/レスポンス型・各種ユーティリティを使う。
// client 層の全体像:
//   1. CustomClientImpl（customClientImpl.ts）が buildCustomOutboundPipeline() でバルブ（Valve）の連鎖を組み立てる。
//   2. impl/inference/* が CustomRequest を作り Pipeline.execute() で送信、SSE を解析してイベントを返す。
//   3. パイプラインは resilience → endpoint → bearer → api-key → proxy → retry → transport の順に処理する。
// `export type { ... }` は型だけの再エクスポート（実行時には消える）、`export * from` はモジュールの全公開シンボルの再エクスポート。
export type { CustomClient } from './customClient.js';
export { streamInferenceSse, type InferenceSseCall } from './impl/inference/inferenceSse.js';
export {
  CustomClientImpl,
  type CreateCustomClientImplOptions,
} from './customClientImpl.js';
export {
  ClientError,
  MALFORMED_RESPONSE_CODE,
  NETWORK_FAILURE_CODE,
  RESPONSE_TOO_LARGE_CODE,
  toClientError,
  type ClientErrorOptions,
  type ToClientErrorOptions,
} from './clientError.js';
export type { CustomApi } from './api/custom.js';
export { CustomApiImpl } from './impl/custom.js';
export { buildCustomOutboundPipeline } from './pipeline/outboundPipelineFactory.js';
export {
  CUSTOM_PROVIDER,
  INFERENCE,
  PUBLIC,
  type Endpoint,
  type EndpointScope,
  type EndpointSource,
  type EndpointType,
} from './endpoint/endpoint.js';
export type {
  EndpointResolver,
  ResolvedEndpoint,
  EndpointReportOptions,
} from './endpoint/endpointResolver.js';
export type {
  IpResolver,
  IpSource,
  ResolvedIp,
  IpReportOptions,
} from './ip/ipResolver.js';
export { BearerValve } from './pipeline/valve/bearerValve.js';
export { ApiKeyValve } from './pipeline/valve/apiKeyValve.js';
export * from './api/inference/inference.js';
export {
  CustomRequest,
  DEFAULT_MAX_RESPONSE_BYTES,
  type CreateCustomRequestOptions,
  type HttpMethod,
} from './request/customRequest.js';
export { CustomRequestBuilder } from './request/customRequestBuilder.js';
export {
  CustomResponse,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  type CreateCustomResponseOptions,
} from './response/customResponse.js';
export { CustomOutboundPipeline } from './pipeline/customOutboundPipeline.js';
export * from './utils/bytesUtils.js';
export * from './utils/jsonUtils.js';
export * from './utils/sseUtils.js';
export * from './utils/modelStreamTimeouts.js';
export * from './utils/headerUtils.js';
export * from './utils/bodyUtils.js';
export * from './utils/networkUtils.js';
export * from './utils/errorUtils.js';
export {
  ResilienceValve,
  type ResilienceFlowControls,
} from './pipeline/valve/resilienceValve.js';
