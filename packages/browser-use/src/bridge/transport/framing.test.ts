/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { MAX_BRIDGE_FRAME_BYTES } from '../protocol.js';
import { encodeFrame, FrameDecoder } from './framing.js';

// 【補足】このファイルの役割: src/bridge/transport/framing.ts（「4 バイトのリトルエンディアン長さ + UTF-8 JSON」
// 形式のフレーム符号化・復号）の単体テスト。ソケットやパイプはメッセージ境界を保証しないため、
// FrameDecoder が「分割されたフレーム」「1 回の受信に詰め込まれた複数フレーム」「上限サイズ」を
// 正しく扱えることが、Host↔拡張・SDK↔Host 双方の通信の前提になる。
describe('FrameDecoder', () => {
  // 【補足】1 つのフレームが長さヘッダーの途中と本体の途中で 3 分割されて届いても、
  // 揃うまでは何も返さず、最後の断片で 1 メッセージを復元することを確認する。
  it('reassembles a frame split across chunks', () => {
    const message = { type: 'event', tabId: 7, method: 'Page.loadEventFired' };
    const frame = encodeFrame(message);
    const decoder = new FrameDecoder();
    // Cut inside the length header and again inside the payload.
    // 長さヘッダーの途中で切り、さらに本体（payload）の途中でも切る。
    expect(decoder.push(frame.subarray(0, 2))).toEqual([]);
    expect(decoder.push(frame.subarray(2, 6))).toEqual([]);
    expect(decoder.push(frame.subarray(6))).toEqual([message]);
  });

  // 【補足】1 回の受信に完全なフレーム 2 つと 3 つ目の先頭 3 バイトが詰め込まれていた場合、
  // 完全な 2 つだけを返し、残りは持ち越して次の受信で 3 つ目を復元することを確認する。
  it('yields every frame packed into one chunk', () => {
    const decoder = new FrameDecoder();
    const third = encodeFrame({ id: 'c' });
    const packed = Buffer.concat([
      encodeFrame({ id: 'a' }),
      encodeFrame({ id: 'b' }),
      third.subarray(0, 3),
    ]);
    expect(decoder.push(packed)).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(decoder.push(third.subarray(3))).toEqual([{ id: 'c' }]);
  });

  // 【補足】境界値テスト: 宣言長が上限 MAX_BRIDGE_FRAME_BYTES を 1 超えるヘッダーは本体を待たずに即例外
  // （巨大な宣言でメモリを溜め込ませる攻撃・不具合を防ぐ）。上限ちょうどの本体は正常に復号できる。
  it('rejects a header above the frame ceiling but decodes one exactly at it', () => {
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(MAX_BRIDGE_FRAME_BYTES + 1, 0);
    expect(() => new FrameDecoder().push(oversized)).toThrow(
      `Bridge frame declares ${MAX_BRIDGE_FRAME_BYTES + 1} bytes; maximum is ${MAX_BRIDGE_FRAME_BYTES}`,
    );

    // The JSON string quotes account for the remaining two bytes.
    // 残りの 2 バイトは JSON 文字列の前後の引用符（"）の分。
    const atCeiling = encodeFrame('x'.repeat(MAX_BRIDGE_FRAME_BYTES - 2));
    expect(atCeiling.byteLength).toBe(MAX_BRIDGE_FRAME_BYTES + 4);
    const [decoded] = new FrameDecoder().push(atCeiling);
    expect(typeof decoded).toBe('string');
    expect(decoded).toHaveLength(MAX_BRIDGE_FRAME_BYTES - 2);
  });
});
