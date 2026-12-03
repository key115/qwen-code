/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomRequest } from '../request/customRequest.js';
import type { CustomResponse } from '../response/customResponse.js';

// 【補足】このファイルの役割: 実際にネットワーク送信を行う「転送層（transport）」のインターフェース。
// 実装は transport/httpTransport.ts の HttpTransport。pipeline/valve/transportValve.ts が protocol 名で選んで呼ぶ。

/** Invokes one protocol-specific request against its response context. （プロトコル固有のリクエストを 1 件送信し、結果を応答コンテキスト（output）へ書き込む。） */
export interface Transport {
  invoke(input: CustomRequest, output: CustomResponse): Promise<void>;
}
