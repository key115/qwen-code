/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パイプライン終端のバルブ TransportValve。リクエストの protocol（例: 'http'）に
// 対応する Transport 実装（transport/httpTransport.ts の HttpTransport など）を選び、実際の送信を任せる。
// outboundPipelineFactory.ts で `{ http: new HttpTransport() }` を渡されて最後に登録される。
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import type { Transport } from '../../transport/transport.js';
import { BaseValve } from './valve.js';

/**
 * Terminal pipeline valve that selects a registered protocol transport. It
 * intentionally does not invoke `next`.
 *
 * 日本語
 * 登録済みのプロトコル別トランスポートを選ぶ、パイプライン終端のバルブ。意図的に `next` を呼ばない。
 */
export class TransportValve extends BaseValve {
  // 【補足】Record<string, Transport> は Java の Map<String, Transport> に相当するオブジェクト型（キー → 実装）。
  constructor(
    private readonly transports: Readonly<Record<string, Transport>>,
  ) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    const transport = this.transports[input.protocol];
    if (!transport) {
      throw new Error(`Unsupported transport protocol: ${input.protocol}`);
    }
    await transport.invoke(input, output);
  }
}
