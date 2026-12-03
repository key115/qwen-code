/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP の実送信を行う HttpTransport。CustomRequest に確定済みの経路
// （proxy / 解決済み IP / 直結）とタイムアウトを fetch の RequestInit に変換し、utils/fetch.ts の
// proxiedFetch() / fetchWithResolvedIp() で送信して、得た Response を output.raw に格納する。
// あわせて modelRequestPhysicalObservation.ts で「物理送信」の観測イベントを発行する。
// 呼び出し元: pipeline/valve/transportValve.ts（outboundPipelineFactory.ts で 'http' として登録）。
import type { CustomRequest } from '../request/customRequest.js';
import type { CustomResponse } from '../response/customResponse.js';
import {
  fetchWithResolvedIp,
  proxiedFetch,
  withFetchTimeouts,
} from '../../utils/fetch.js';
import type { Transport } from './transport.js';
import {
  beginModelPhysicalSend,
  failModelPhysicalSend,
  finishModelPhysicalSend,
} from './modelRequestPhysicalObservation.js';

/**
 * Protocol-neutral HTTP wire transport. The input owns route selection results;
 * this transport only applies proxy, resolved-IP, or direct dispatch.
 *
 * 日本語
 * プロトコル非依存の HTTP 送信トランスポート。経路選択の結果は入力（CustomRequest）が持っており、
 * このトランスポートはプロキシ経由・解決済み IP への直結・通常の直接送信のいずれかを適用するだけ。
 * 【補足】HTTP のエラーステータス（4xx/5xx）は例外にせず output.raw にそのまま入れる。例外になるのは
 * 接続失敗・タイムアウト・中断などネットワーク層の失敗のみ。
 */
export class HttpTransport implements Transport {
  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    // Caller cancellation stays attached for the whole send, including body reads.
    // 呼び出し側のキャンセル（signal）は、本文の読み取りを含む送信全体にわたって有効なままにする。
    // 【補足】withFetchTimeouts() は接続・応答ヘッダー・本文アイドルの各期限を RequestInit に組み込む。
    // 応答ヘッダー期限は responseHeadersTimeoutMs を優先し、無ければ requestTimeoutMs を使う。
    // ストリーミングでは本文アイドル期限を 0（無効）にする: SSE 側（sse-client.ts）が初回イベント後から
    // 独自にアイドル監視するため、fetch レベルで二重に監視しない【推測】。
    const signal = input.signal;
    const init = withFetchTimeouts(
        {
          method: input.method,
          headers: { ...input.headers },
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(signal !== undefined ? { signal } : {}),
          ...(input.redirect !== undefined ? { redirect: input.redirect } : {}),
        },
        {
          ...(input.connectTimeoutMs !== undefined
            ? { connectTimeoutMs: input.connectTimeoutMs }
            : {}),
          ...(input.responseHeadersTimeoutMs !== undefined
            ? { requestTimeoutMs: input.responseHeadersTimeoutMs }
            : input.requestTimeoutMs !== undefined
              ? { requestTimeoutMs: input.requestTimeoutMs }
              : {}),
          bodyIdleTimeoutMs: input.streamResponse ? 0 : input.bodyIdleTimeoutMs,
        },
      );
      // 【補足】送信経路の優先順位: proxy 指定 → 解決済み IP（Host 名は元のものを保持して TLS/SNI を通す）→ 通常送信。
      // 観測（observation）は購読者が登録されているときだけ有効になり、失敗しても送信結果には影響しない。
      const observation = beginModelPhysicalSend(input);
      try {
        output.raw = input.proxy
          ? await proxiedFetch(input.url, init, { proxyUrl: input.proxy })
          : input.ip
            ? await fetchWithResolvedIp(input.url, init, {
                ip: input.ip,
                originalHostname: new URL(input.url).hostname,
              })
            : await proxiedFetch(input.url, init);
        finishModelPhysicalSend(observation, () => output.raw?.status);
      } catch (error) {
        failModelPhysicalSend(observation, error);
        throw error;
      }
  }
}
