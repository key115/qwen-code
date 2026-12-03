/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { test } from 'vitest';

import { encodeFrame, FrameDecoder } from '../transport/framing.js';
import {
  encodeNativeMessagingOutput,
  NATIVE_MESSAGE_CHUNK_TYPE,
} from './native-messaging-output.js';

// 【補足】このファイルの役割: src/bridge/native-host/native-messaging-output.ts の
// encodeNativeMessagingOutput()（Native Host → Chrome 拡張へ stdout で送るメッセージの符号化）の単体テスト。
// Chrome の Native Messaging は Host → Chrome 方向の 1 メッセージを 1 MiB に制限しているため、
// それを超えるメッセージは base64 の断片（chunk）に分割し、拡張側で再構成する。
// その「境界ちょうど」「1 バイト超過」「大きなメッセージ」での振る舞いを検証する。
// 呼び出し元は native-host/index.ts の sendNative()。

// The wire contract this module exists to honour (docs/design/browser-use.md:
// "Native Host messages sent to Chrome are limited to 1 MiB"). Pinned as a
// literal on purpose: a boundary derived from the module's own threshold
// would follow the threshold if it were ever raised past what Chrome accepts.
//
// 日本語
// このモジュールが守るために存在する通信上の契約（docs/design/browser-use.md:
// 「Chrome へ送る Native Host のメッセージは 1 MiB に制限される」）。あえてリテラル値で固定している:
// モジュール自身の閾値から境界を導くと、その閾値が将来 Chrome の受け付ける上限を超えて
// 引き上げられた場合にも、テストの境界が一緒に動いて検出できなくなるため。
const CHROME_NATIVE_MESSAGE_LIMIT_BYTES = 1_048_576;

// 【補足】分割された各フレームの中身（封筒）の形。id でグループを識別し、index は 0 始まりの連番、
// total は総数、data は元 JSON バイト列の一部を base64 にしたもの。
interface ChunkEnvelope {
  type: string;
  id: string;
  index: number;
  total: number;
  data: string;
}

// 【補足】各フレームを独立した FrameDecoder で復号する（1 フレーム = 1 メッセージであることの確認も兼ねる）。
function decodeAll(frames: Buffer[]): ChunkEnvelope[] {
  return frames.flatMap(
    (frame) => new FrameDecoder().push(frame) as ChunkEnvelope[],
  );
}

/** A request whose encoded frame is exactly `frameBytes` long. （符号化したフレームがちょうど `frameBytes` バイトになるリクエスト） */
// 【補足】text が空のときのフレーム長（4 バイトの長さヘッダー + JSON）を測り、残りを 'a' で埋めて長さを合わせる。
function messageWithFrameLength(frameBytes: number): {
  type: string;
  id: string;
  text: string;
} {
  const base = { type: 'request', id: 'boundary', text: '' };
  const overhead = encodeFrame(base).length;
  return { ...base, text: 'a'.repeat(frameBytes - overhead) };
}

// 【補足】約 1 MB の NUL 文字（JSON では \u0000 と 6 バイトにエスケープされ約 6 MB に膨らむ）を含むメッセージが
// 複数フレームに分割され、各フレームが 1 MiB 以下、封筒の id/index/total が正しく、
// base64 を連結・復号すると元のメッセージに戻ることを確認する。
test('chunks host output below the Chrome Native Messaging limit', () => {
  const message = {
    type: 'request',
    id: 'large-request',
    text: '\u0000'.repeat(1_000_000),
  };
  const frames = encodeNativeMessagingOutput(message, 'chunk-1');
  assert.ok(frames.length > 1);
  assert.ok(
    frames.every((frame) => frame.length <= CHROME_NATIVE_MESSAGE_LIMIT_BYTES),
  );

  const decoded = decodeAll(frames);
  assert.equal(decoded.length, frames.length);
  // The envelope the extension validates before reassembly: the caller's id,
  // a 0-based contiguous index in emission order, and the group total.
  // 拡張が再構成の前に検証する封筒: 呼び出し側が渡した id、送出順に 0 から連続する index、グループの総数 total。
  decoded.forEach((part, index) => {
    const { data, ...envelope } = part;
    assert.deepEqual(envelope, {
      type: NATIVE_MESSAGE_CHUNK_TYPE,
      id: 'chunk-1',
      index,
      total: frames.length,
    });
    assert.equal(typeof data, 'string');
  });
  const payload = Buffer.concat(
    decoded.map((part) => Buffer.from(part.data, 'base64')),
  );
  assert.deepEqual(JSON.parse(payload.toString()), message);
});

// 【補足】境界値: フレームがちょうど 1 MiB なら分割せず、元のフレームのまま 1 つで送ることを確認する。
test('sends a frame exactly at the Chrome limit unchunked', () => {
  const message = messageWithFrameLength(CHROME_NATIVE_MESSAGE_LIMIT_BYTES);
  const frames = encodeNativeMessagingOutput(message, 'chunk-2');
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.length, CHROME_NATIVE_MESSAGE_LIMIT_BYTES);
  assert.deepEqual(new FrameDecoder().push(frames[0]!), [message]);
});

// 【補足】境界値: 1 MiB を 1 バイトでも超えると分割され、全フレームが上限以下で正しく再構成できることを確認する。
test('chunks a frame one byte over the Chrome limit', () => {
  const message = messageWithFrameLength(CHROME_NATIVE_MESSAGE_LIMIT_BYTES + 1);
  const frames = encodeNativeMessagingOutput(message, 'chunk-3');
  assert.ok(frames.length > 1);
  assert.ok(
    frames.every((frame) => frame.length <= CHROME_NATIVE_MESSAGE_LIMIT_BYTES),
  );
  const decoded = decodeAll(frames);
  assert.deepEqual(
    decoded.map(({ type, id, index, total }) => ({ type, id, index, total })),
    decoded.map((_, index) => ({
      type: NATIVE_MESSAGE_CHUNK_TYPE,
      id: 'chunk-3',
      index,
      total: frames.length,
    })),
  );
  const payload = Buffer.concat(
    decoded.map((part) => Buffer.from(part.data, 'base64')),
  );
  assert.deepEqual(JSON.parse(payload.toString()), message);
});
