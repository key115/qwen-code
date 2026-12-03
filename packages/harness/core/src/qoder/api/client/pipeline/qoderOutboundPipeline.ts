/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 共通の CustomOutboundPipeline を Qoder 用に型だけ絞り込んだサブクラス。
// 処理内容は親クラスのままで、入出力の型を QoderRequest / QoderResponse として扱えるようにする。
// outboundPipelineFactory.ts の buildQoderOutboundPipeline() で生成される。

import { CustomOutboundPipeline } from '../../../../client/pipeline/customOutboundPipeline.js';
import type { QoderRequest } from '../request/qoderRequest.js';
import type { QoderResponse } from '../response/qoderResponse.js';

/**
 * The Qoder-specific outbound pipeline: narrows the base pipeline contract to
 * {@link QoderRequest} / {@link QoderResponse}.
 *
 * 日本語
 * Qoder 専用の出站パイプライン: 基底パイプラインの契約を {@link QoderRequest} / {@link QoderResponse} に絞り込む。
 * 【補足】execute() の `as Promise<QoderResponse>` は型アサーション（Java のキャストに近いが、実行時チェックはない）。
 * 初期出力として QoderResponse.initial を渡しているので、実際に返るのは QoderResponse である。
 */
export class QoderOutboundPipeline extends CustomOutboundPipeline {
  constructor(initialOutput: () => QoderResponse) {
    super(initialOutput);
  }

  override async execute(input: QoderRequest): Promise<QoderResponse> {
    return super.execute(input) as Promise<QoderResponse>;
  }

  override async invoke(
    input: QoderRequest,
    output: QoderResponse,
  ): Promise<void> {
    await super.invoke(input, output);
  }
}
