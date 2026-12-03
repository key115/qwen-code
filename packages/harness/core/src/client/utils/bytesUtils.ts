/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 応答本文をサイズ上限付きで読み切るユーティリティ readBoundedResponseBody()。
// 巨大な応答でメモリを使い果たさないための防御。呼び出し元: response/customResponse.ts の readBody()。
import { ClientError, RESPONSE_TOO_LARGE_CODE } from '../clientError.js';

/** 按响应头与累计读取量限制缓冲字节数，退出时取消 reader。 （応答ヘッダー（Content-Length）と累積読み取り量の両方でバッファするバイト数を制限し、終了時には reader をキャンセルする。） */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  operation: string,
): Promise<Uint8Array> {
  // 【補足】手順:
  //   1. Content-Length が上限を超えると宣言されていれば、読む前に RESPONSE_TOO_LARGE で失敗する
  //      （ヘッダーが無いと Number(null)=0 になり、この検査は素通りする）。
  //   2. ReadableStream の reader でチャンクを読みながら累計し、上限を超えた時点で失敗する
  //      （Content-Length が偽り・省略されている場合への備え）。
  //   3. finally で reader.cancel() し、途中で抜けても接続資源を解放する。
  //   4. 集めたチャンクを 1 つの Uint8Array に連結して返す。
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ClientError(
      `${operation}: response exceeds the ${maxBytes}-byte download limit`,
      { code: RESPONSE_TOO_LARGE_CODE, operation, statusCode: response.status },
    );
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ClientError(
          `${operation}: response exceeds the ${maxBytes}-byte download limit`,
          {
            code: RESPONSE_TOO_LARGE_CODE,
            operation,
            statusCode: response.status,
          },
        );
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
