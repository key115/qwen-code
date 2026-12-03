/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder ゲートウェイ向けの出站（outbound）HTTP パイプラインを組み立てる。
// パイプラインは「バルブ（valve）」を順に連結した処理チェーンで、Servlet Filter チェーンに近い。
// 各バルブは前処理をしてから次段を呼び、戻ってきた後に後処理（401 時の再試行など）もできる。
// 呼び出し元は qoderClientFactory.ts の createQoderClient()。作られたパイプラインは
// impl/models/models.ts と impl/inference/inference.ts の両方で共有される。

import { HttpTransport } from '../../../../client/transport/httpTransport.js';
import { ProxyValve } from '../../../../client/pipeline/valve/proxyValve.js';
import { ResilienceValve } from '../../../../client/pipeline/valve/resilienceValve.js';
import {
  DEFAULT_MODEL_STREAM_FIRST_PAYLOAD_TIMEOUT_MS,
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
} from '../../../../client/utils/modelStreamTimeouts.js';
import { RetryValve } from '../../../../client/pipeline/valve/retryValve.js';
import { TransportValve } from '../../../../client/pipeline/valve/transportValve.js';
import type { Transport } from '../../../../client/transport/transport.js';
import { QoderOutboundPipeline } from '../pipeline/qoderOutboundPipeline.js';
import { QoderResponse } from '../response/qoderResponse.js';
import {
  QoderAttributionValve,
  type QoderAttributionValveOptions,
} from './valve/attributionValve.js';
import {
  QoderAuthValve,
  type QoderTokenProvider,
} from './valve/authValve.js';

export interface BuildQoderOutboundPipelineOptions {
  readonly tokenProvider: QoderTokenProvider;
  readonly attribution: QoderAttributionValveOptions;
  /** Wire transport override; tests use a fake, production uses fetch. （実際の通信を行うトランスポートの差し替え。テストは偽物、本番は fetch を使う。） */
  readonly transport?: Transport;
}

/**
 * Qoder 开源出站管线：
 * 登录门禁/动态 Bearer → 容错预算 → 代理 → 重试 → 归因/请求 ID → 传输。
 *
 * 没有商业化栈的 WASM 签名、UMID、HMAC；这些能力不需要，也不应在开源包中出现。
 *
 * 日本語
 * Qoder のオープンソース版出站パイプライン:
 * ログイン門番/動的 Bearer トークン → 回復性（resilience）の予算 → プロキシ → 再試行 → 帰属情報/リクエスト ID → 送信。
 *
 * 商用版スタックにある WASM 署名・UMID・HMAC は含まない。これらは不要であり、オープンソースのパッケージに含めるべきでもない。
 *
 * 【補足】append() は末尾に追加するので、追加した順番がそのまま実行順になる。順番には意味がある:
 * 1. auth を先頭に置くことで、401 を受けたときに「トークンを強制更新してから後続全体をやり直す」ことができる。
 * 2. resilience がタイムアウトや試行回数を確定し、それを retry と transport が読む。
 * 3. attribution を retry より後に置くことで、再試行の物理送信ごとに新しい X-Request-Id が振られる。
 * 4. 最後の transport が実際に fetch する。
 */
export function buildQoderOutboundPipeline(
  options: BuildQoderOutboundPipelineOptions,
): QoderOutboundPipeline {
  const pipeline = new QoderOutboundPipeline(QoderResponse.initial);
  pipeline.append('auth', new QoderAuthValve(options.tokenProvider));
  pipeline.append(
    'resilience',
    new ResilienceValve({
      firstPayloadTimeoutMs: DEFAULT_MODEL_STREAM_FIRST_PAYLOAD_TIMEOUT_MS,
      bodyIdleTimeoutMs: DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
      resetTimeoutOnStreamActivity: true,
    }),
  );
  // 【補足】プロキシインスタンスを渡さない（undefined）ので、固定のプロキシ設定は使わない。
  pipeline.append('proxy', new ProxyValve(undefined));
  pipeline.append('retry', new RetryValve());
  pipeline.append(
    'attribution',
    new QoderAttributionValve(options.attribution),
  );
  pipeline.append(
    'transport',
    new TransportValve({ http: options.transport ?? new HttpTransport() }),
  );
  return pipeline;
}
