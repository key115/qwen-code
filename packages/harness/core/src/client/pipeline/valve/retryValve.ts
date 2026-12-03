/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 送信失敗時に再試行するバルブ RetryValve。transport の直前に置かれ、
// 失敗が「再送しても安全か」を HTTP ステータス・ネットワーク失敗フェーズ・冪等性から判定して、
// ResilienceValve が確定した maxAttempts の範囲で後続（transport）を再実行する。
// 【補足】待ち時間（バックオフ）は入れず即座に再送する点に注意。
import { isServerRetryDisabled } from '../../../protocol/provider/qoder-api-error.js';
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import {
  isPreRequestFailurePhase,
  isTlsCertRouteFailure,
  type NetworkFailurePhase,
  readNetworkFailurePhase,
} from '../../utils/networkUtils.js';
import { BaseValve } from './valve.js';

// 【補足】サーバーが要求を「実行していない」ことが明らかなステータス（429 Too Many Requests / 503 Service Unavailable）。
// 冪等性に関係なく再送してよい。
const UNEXECUTED_STATUSES: readonly number[] = [429, 503];

// 【補足】サーバー側で実行されたかどうか判断できないステータス（タイムアウト・内部エラー・ゲートウェイ系）。
// 冪等な要求に限り再送する。
const UNDECIDED_STATUSES: readonly number[] = [408, 500, 502, 504];

// 【補足】冪等な要求なら再送してよいネットワーク失敗フェーズ（応答本文の受信中 'response_body' や 'abort' は含まない）。
// 非冪等な要求は networkUtils.ts の isPreRequestFailurePhase()（要求が相手に届く前の失敗）のときだけ再送する。
const REPLAYABLE_PHASES: ReadonlySet<NetworkFailurePhase> = new Set([
  'dns',
  'proxy_connect',
  'connect',
  'tls',
  'request_write',
  'response_headers',
  'timeout',
]);

export class RetryValve extends BaseValve {
  async invoke(
    request: CustomRequest,
    response: CustomResponse,
  ): Promise<void> {
    try {
      await this.getNext()!.invoke(request, response);
    } catch (error) {
      // 【補足】残り試行回数が 1 以下、または再送不可と判定された失敗はそのまま投げ直す。
      // 再送時は前回の応答（raw）を消し、maxAttempts を 1 減らして自分自身を再帰呼び出しする。
      // 【補足】HTTP エラーステータスは fetch では例外にならないため、ここに statusCode 付きで届くのは
      // 下流（transport 等）が statusCode 付きエラーを投げた場合に限られる【推測】。
      const attempts = request.maxAttempts ?? 0;
      if (attempts <= 1 || !this.retryable(error, request)) {
        throw error;
      }
      response.raw = undefined;
      request.maxAttempts = attempts - 1;
      return this.invoke(request, response);
    }
  }

  // 【補足】再送可否の判定順: 呼び出し側の中断 → 本文が再送不能 → サーバーが retryable=false を明示 →
  // HTTP ステータスで判定 → ネットワーク失敗フェーズで判定（TLS 証明書エラーは経路を変えないと直らないので不可）。
  private retryable(error: unknown, request: CustomRequest): boolean {
    if (request.signal?.aborted) return false;
    if (request.bodyReplayable === false) return false;
    if (isServerRetryDisabled(error)) return false;

    const status = this.thrownStatus(error);
    if (status !== undefined) return this.statusReplayable(status, request);

    const phase = readNetworkFailurePhase(error, {
      callerSignal: request.signal,
    });
    if (isTlsCertRouteFailure(phase, error)) return false;
    return this.phaseReplayable(phase, request);
  }

  private statusReplayable(status: number, request: CustomRequest): boolean {
    if (UNEXECUTED_STATUSES.includes(status)) return true;
    return request.idempotent === true && UNDECIDED_STATUSES.includes(status);
  }

  private phaseReplayable(
    phase: NetworkFailurePhase,
    request: CustomRequest,
  ): boolean {
    if (request.idempotent === true) return REPLAYABLE_PHASES.has(phase);
    return isPreRequestFailurePhase(phase);
  }

  private thrownStatus(error: unknown): number | undefined {
    const status = (error as { statusCode?: unknown } | undefined)?.statusCode;
    return typeof status === 'number' ? status : undefined;
  }
}
