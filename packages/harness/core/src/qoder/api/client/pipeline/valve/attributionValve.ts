/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder ゲートウェイが要求する識別用ヘッダー（クライアント種別・バージョン・
// リクエスト ID・セッション ID・ターン ID）を付与するバルブ。outboundPipelineFactory.ts で retry の後、transport の直前に置かれる。
// サーバー側はこれらで利用量の計上やログの相関を行う。

import { randomUUID } from 'node:crypto';

import { BaseValve } from '../../../../../client/pipeline/valve/valve.js';
import { QODER_CLIENT_TYPE } from '../../../regions.js';
import type { QoderRequest } from '../../request/qoderRequest.js';
import type { QoderResponse } from '../../response/qoderResponse.js';

export interface QoderAttributionValveOptions {
  readonly clientVersion: string;
  readonly generateId?: () => string;
}

/**
 * Qoder attribution and per-request correlation headers.
 *
 * Sits after the retry stage so every physical send gets a fresh
 * `X-Request-Id`, while `X-Session-Id` and `X-Request-Set-Id` stay stable for
 * the session and user turn.
 *
 * 日本語
 * Qoder の帰属（attribution）ヘッダーと、リクエストごとの相関ヘッダーを付ける。
 * 再試行（retry）段の後ろに置かれているので、物理的な送信のたびに新しい `X-Request-Id` が振られる。
 * 一方 `X-Session-Id` と `X-Request-Set-Id` はセッション・ユーザーターンの間は同じ値のまま。
 */
export class QoderAttributionValve extends BaseValve {
  private readonly generateId: () => string;

  constructor(private readonly options: QoderAttributionValveOptions) {
    super();
    this.generateId = options.generateId ?? randomUUID;
  }

  async invoke(request: QoderRequest, response: QoderResponse): Promise<void> {
    request.setHeader('Cosy-ClientType', QODER_CLIENT_TYPE);
    request.setHeader('Cosy-Version', this.options.clientVersion);
    request.setHeader('X-Request-Id', this.generateId());
    if (request.sessionId) {
      request.setHeader('X-Session-Id', request.sessionId);
    }
    if (request.requestSetId) {
      request.setHeader('X-Request-Set-Id', request.requestSetId);
    }
    // 【補足】`!` は非 null アサーション（「null ではない」とコンパイラに伝えるだけで実行時チェックはしない）。
    // transport より前のバルブなので次段は必ず存在する。
    await this.getNext()!.invoke(request, response);
  }
}
