/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_BRIDGE_FRAME_BYTES } from '../protocol.js';

// 【補足】このファイルの役割: ブリッジのフレーム形式の符号化・復号。
// 形式は「4 バイトのリトルエンディアン長さ + UTF-8 JSON 本体」で、Chrome Native Messaging の
// stdin/stdout と同じ形式。そのため Host↔拡張（stdio）と SDK↔Host（ソケット）の両方で共用される。
// 利用者: native-host/index.ts、native-host/native-messaging-output.ts、chrome-extension-transport.ts。

// 【補足】値を JSON にして長さヘッダーを付けた Buffer を返す。上限超過は例外。
// Buffer.allocUnsafe は 0 埋めしない高速な確保（直後に全 4 バイトを書くので安全）。
export function encodeFrame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8');
  if (payload.byteLength > MAX_BRIDGE_FRAME_BYTES) {
    throw new Error(`Bridge frame exceeds ${MAX_BRIDGE_FRAME_BYTES} bytes`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

// 【補足】ストリーム（TCP/ソケット/パイプ）はメッセージ境界を保証せず、1 回の data イベントに
// フレームの一部や複数フレームが混在しうる。FrameDecoder は受信バイトを溜め、完全なフレームが
// 揃った分だけ JSON として取り出す。push() は 0 個以上のメッセージを返し、残りは次回に持ち越す。
// 宣言長が上限を超えたら例外（呼び出し側は接続を破棄する）。
export class FrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffered =
      this.buffered.byteLength === 0
        ? chunk
        : Buffer.concat([this.buffered, chunk]);
    const messages: unknown[] = [];
    while (this.buffered.byteLength >= 4) {
      const length = this.buffered.readUInt32LE(0);
      if (length > MAX_BRIDGE_FRAME_BYTES) {
        throw new Error(
          `Bridge frame declares ${length} bytes; maximum is ${MAX_BRIDGE_FRAME_BYTES}`,
        );
      }
      if (this.buffered.byteLength < length + 4) break;
      const payload = this.buffered.subarray(4, length + 4);
      this.buffered = this.buffered.subarray(length + 4);
      messages.push(JSON.parse(payload.toString('utf8')) as unknown);
    }
    return messages;
  }
}
