/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamJsonSse, streamSse } from './sseUtils.js';

// 【補足】このファイルの役割: sseUtils.ts の SSE（Server-Sent Events）読み取りユーティリティのテスト。
// - streamSse(): HTTP レスポンス本文を SSE フレーム（id / event / data）単位で返す非同期イテレータ。
//   client/response/customResponse.ts から使われる。
// - streamJsonSse(): data 部分を JSON としてパースして返す版。LLM のストリーミング応答で
//   「最初のデータが来ない」「途中で止まる」を検知するタイムアウト機能を持つ。
// タイムアウト系のテストは vi.useFakeTimers() で時間を擬似的に進め、実時間を待たずに検証する。
// 応答本文は new Response(ReadableStream) で作り、controller.enqueue() でサーバー送信を模倣する。

describe('streamSse', () => {
  // 【補足】空行（\n\n）で区切られた各フレームから id / event / data が正しく取り出されることを確認。
  // 存在しないフィールド（2 つ目のフレームの id/event）はキー自体が付かない点も検証している。
  // `for await` は Java の拡張 for 文に近いが、非同期イテレータ（AsyncIterable）を 1 件ずつ await して回す構文。
  it('preserves data, event, and id from each complete frame', async () => {
    const response = new Response(
      'id: event-1\nevent: update\ndata: {"ok":true}\n\ndata: [DONE]\n\n',
    );

    const frames = [];
    for await (const frame of streamSse(response, 'stream')) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      { id: 'event-1', event: 'update', data: '{"ok":true}' },
      { data: '[DONE]' },
    ]);
  });
});

describe('streamJsonSse', () => {
  // 【補足】各テストで有効にした偽タイマー（fake timers）を元に戻し、他テストへの影響を防ぐ。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】正常系: 最初のペイロードが制限時間（firstPayloadTimeoutMs）内に届けば JSON に変換されて返る。
  it('decodes a payload within the first-payload budget', async () => {
    const response = new Response('data: {"ok":true}\n\n');

    const values: unknown[] = [];
    for await (const value of streamJsonSse(response, 'stream', {
      firstPayloadTimeoutMs: 50,
    })) {
      values.push(value);
    }

    expect(values).toEqual([{ ok: true }]);
  });

  // 【補足】何も送ってこないストリームで、50ms 経過後に「first payload timeout」で失敗することを確認。
  // 手順: (1) next() を先に呼んで Promise を保持 (2) rejects の検証を先に仕掛けておく
  // （未処理の reject 警告を避けるため）(3) 偽タイマーを 50ms 進める (4) 検証完了を待つ。
  it('fails when no first payload arrives before its budget', async () => {
    vi.useFakeTimers();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start() {},
      }),
    );
    const iterator = streamJsonSse(response, 'stream', {
      firstPayloadTimeoutMs: 50,
    });
    const next = iterator.next();
    const rejection = (async () => {
      await expect(next).rejects.toThrow('stream: first payload timeout');
    })();

    await vi.advanceTimersByTimeAsync(50);

    await rejection;
  });

  // 【補足】既定（resetTimeoutOnStreamActivity 未指定）では、':keepalive' のような SSE コメント行は
  // 「ペイロード」とみなされずタイマーをリセットしない。40ms + 10ms = 50ms で予定どおりタイムアウトする。
  it('keeps payload-based timeout semantics by default', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      }),
    );
    const iterator = streamJsonSse(response, 'stream', {
      firstPayloadTimeoutMs: 50,
    });
    const next = iterator.next();
    const rejection = (async () => {
      await expect(next).rejects.toThrow('stream: first payload timeout');
    })();

    await vi.advanceTimersByTimeAsync(40);
    streamController.enqueue(new TextEncoder().encode(':keepalive\n\n'));
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
  });

  // 【補足】resetTimeoutOnStreamActivity: true でも、「最初のペイロード」の待ち時間は keepalive で延長されない。
  // サーバーが keepalive だけ送り続けて本データを返さない状況を検知するための仕様。
  // エラーには phase: 'first_payload' が付き、呼び出し側がどの段階のタイムアウトか判別できる。
  it('does not extend the first-payload budget with keepalive comments', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      }),
    );
    const iterator = streamJsonSse(response, 'stream', {
      firstPayloadTimeoutMs: 50,
      resetTimeoutOnStreamActivity: true,
    });
    const nextError = iterator.next().catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(40);
    streamController.enqueue(new TextEncoder().encode(':keepalive\n\n'));
    await vi.advanceTimersByTimeAsync(20);

    await expect(nextError).resolves.toMatchObject({
      message: 'stream: first payload timeout',
      phase: 'first_payload',
    });
  });

  // 【補足】最初のペイロード受信後は bodyIdleTimeoutMs（本文の無通信時間）の監視に切り替わる。
  // 2 件目が 50ms 届かなければ phase: 'stream_idle' のエラーになることを確認する。
  it('fails after the body-idle budget once a payload has arrived', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      }),
    );
    const iterator = streamJsonSse(response, 'stream', {
      firstPayloadTimeoutMs: 50,
      bodyIdleTimeoutMs: 50,
    });

    const first = iterator.next();
    streamController.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
    await expect(first).resolves.toEqual({
      done: false,
      value: { ok: true },
    });

    const next = iterator.next();
    const nextError = next.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50);

    await expect(nextError).resolves.toMatchObject({
      message: 'stream: stream idle timeout',
      phase: 'stream_idle',
    });
  });

  // 【補足】resetTimeoutOnStreamActivity: true のとき、本文受信開始後は keepalive でも
  // 無通信タイマーがリセットされる。40ms + 40ms = 80ms（> 50ms）経っても途中の keepalive により
  // タイムアウトせず、2 件目のデータを受け取れることを確認する。最後に return() でストリームを閉じる。
  it('resets the body-idle budget on keepalive activity', async () => {
    vi.useFakeTimers();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      }),
    );
    const iterator = streamJsonSse<{ ok: boolean }>(response, 'stream', {
      firstPayloadTimeoutMs: 200,
      bodyIdleTimeoutMs: 50,
      resetTimeoutOnStreamActivity: true,
    });

    const first = iterator.next();
    streamController.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
    await expect(first).resolves.toEqual({
      done: false,
      value: { ok: true },
    });

    const next = iterator.next();
    await vi.advanceTimersByTimeAsync(40);
    streamController.enqueue(new TextEncoder().encode(':keepalive\n\n'));
    await vi.advanceTimersByTimeAsync(40);
    streamController.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));

    await expect(next).resolves.toEqual({
      done: false,
      value: { ok: true },
    });
    await iterator.return(undefined);
  });
});
