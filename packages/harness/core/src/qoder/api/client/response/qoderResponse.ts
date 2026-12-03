/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder パイプラインの出力（レスポンス）型。共通の CustomResponse に、
// Qoder ゲートウェイ固有のリクエスト ID ヘッダー名とトレース ID の取り出しを追加する。
// pipeline/outboundPipelineFactory.ts で QoderResponse.initial が初期出力の生成関数として渡される。

import { CustomResponse } from '../../../../client/response/customResponse.js';

/** The executed result of a {@link QoderRequest}. （{@link QoderRequest} を実行した結果。） */
export class QoderResponse extends CustomResponse {
  // 【補足】サーバー側のリクエスト ID を探すヘッダー名の候補（先頭から順に探し、無ければ生成時の ID を使う）。エラー報告時の requestId に使われる。
  protected override get requestIdHeaderNames(): readonly string[] {
    return ['x-request-id', 'x-qoder-request-id', 'request-id'];
  }

  /** Gateway trace id, when the response carries one. （レスポンスに含まれていればゲートウェイのトレース ID を返す。） */
  // 【補足】raw は fetch の Response オブジェクト。まだ送信前なら undefined なので `?.` で安全に参照する。
  get traceId(): string | undefined {
    return this.raw?.headers.get('sw-trace-id') ?? undefined;
  }

  static override initial(): QoderResponse {
    return new QoderResponse();
  }
}
