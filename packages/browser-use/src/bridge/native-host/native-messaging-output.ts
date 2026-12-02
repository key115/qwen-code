/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { encodeFrame } from '../transport/framing.js';

// 【補足】このファイルの役割: Native Host → Chrome 拡張（stdout）へ送るメッセージの符号化。
// Chrome の Native Messaging は「Host から拡張へ」の 1 メッセージを最大 1 MB に制限しているため、
// それを超える JSON（大きなスクリーンショットや DOM スナップショットなど）は分割して送る。
// 分割片は type='qwen.browser.chunk' のメッセージで、拡張側
// （packages/chrome-extension/src/background/browser-use-bridge.js）が id ごとに index 順で結合して元に戻す。
// 呼び出し元: native-host/index.ts の sendNative()。
export const NATIVE_MESSAGE_CHUNK_TYPE = 'qwen.browser.chunk';
const MAX_NATIVE_MESSAGE_BYTES = 1_048_576;
const CHUNK_BYTES = 700_000;

// 【補足】1 MB 以内ならそのまま 1 フレームで返す。超える場合は JSON バイト列を 700,000 バイトずつに
// 切り、base64（約 4/3 倍に膨らむ）にして各チャンクのフレームを作る。700,000 × 4/3 ≒ 933 KB なので、
// 包みの JSON を含めても 1 MB 制限に収まる。chunkId は同一メッセージの分割片を束ねる ID。
export function encodeNativeMessagingOutput(
  message: unknown,
  chunkId: string,
): Buffer[] {
  const direct = encodeFrame(message);
  if (direct.length <= MAX_NATIVE_MESSAGE_BYTES) return [direct];

  const payload = Buffer.from(JSON.stringify(message));
  const total = Math.ceil(payload.length / CHUNK_BYTES);
  return Array.from({ length: total }, (_, index) =>
    encodeFrame({
      type: NATIVE_MESSAGE_CHUNK_TYPE,
      id: chunkId,
      index,
      total,
      data: payload
        .subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)
        .toString('base64'),
    }),
  );
}
