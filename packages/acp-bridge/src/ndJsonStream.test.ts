/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ndJsonStream.ts の ndJsonStream()（ACP の JSON-RPC 2.0 メッセージを
// NDJSON = 1 行 1 JSON のバイト列と相互変換する通信路）を検証するテスト。
// - 本体は ACP SDK の同名関数の代替で、spawnChannel.ts（デーモン ↔ ACP 子プロセスの stdio）や
//   packages/cli/src/acp-integration/acpAgent.ts から使われる。
// - 第 4 引数 limits を渡すと「有界（bounded）モード」になり、フレームサイズ・デコード済みキュー・
//   未応答リクエスト台帳・JSON 構造の上限、背圧（backpressure）、ペイロードを出さないログなどの防御が
//   働く。渡さなければ SDK 互換の「レガシーモード」（パース失敗は console.error して読み飛ばす）。
// - テストは大きく、(1) レガシーモードの基本的な分割・連結・フック、(2) 有界モードのフレーム上限、
//   (3) キュー飽和時の背圧と fail-closed（失敗したら閉じる）、(4) JSON-RPC の妥当性検証と
//   リクエスト/応答台帳、(5) ログに秘密情報を出さないこと、を確認する。
import { describe, expect, it, vi } from 'vitest';
import { format } from 'node:util';
import {
  ClientSideConnection,
  type AnyMessage,
} from '@agentclientprotocol/sdk';
import {
  NDJSON_QUEUE_SATURATION_GRACE_MS,
  NdJsonIncompleteFrameError,
  NdJsonQueueLimitError,
  ndJsonStream,
  type NdJsonStreamLimits,
} from './ndJsonStream.js';
import {
  CHANNEL_LIVENESS_INTERVAL_MS,
  CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
} from './channel-liveness.js';

// 【補足】以下はテスト用ヘルパー:
// - message(): JSON-RPC 通知を作る。`satisfies AnyMessage` は「型に合っているか検査はするが、
//   推論される型は具体的なまま残す」構文（`as` のような型の書き換えはしない）。
// - byteStream(): 与えたチャンクを順に流して閉じる入力ストリーム（相手プロセスの stdout の代わり）。
// - limits(): テスト用の小さな上限値（1 フレーム 1024 バイト、キュー 4 件 / 4096 バイト）に、
//   部分的な上書き（Partial<T> = 全プロパティを省略可能にした型）を重ねる。
// - readAll(): ストリームが終わるまで全メッセージを読む。writeOne(): 1 件書き込む。
const encoder = new TextEncoder();

function message(method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0', method, params } satisfies AnyMessage;
}

function byteStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function limits(
  overrides: Partial<NdJsonStreamLimits> = {},
): NdJsonStreamLimits {
  return {
    maxFrameBytes: 1024,
    maxQueuedMessages: 4,
    maxQueuedBytes: 4096,
    ...overrides,
  };
}

async function readAll(readable: ReadableStream<AnyMessage>) {
  const reader = readable.getReader();
  const out: AnyMessage[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

async function writeOne(
  writable: WritableStream<AnyMessage>,
  msg: AnyMessage,
): Promise<void> {
  const writer = writable.getWriter();
  try {
    await writer.write(msg);
  } finally {
    writer.releaseLock();
  }
}

describe('ndJsonStream', () => {
  // 【補足】ACP SDK の ClientSideConnection と組み合わせた検証。fs/read_text_file の path が数値という
  // 不正な params は、ハンドラー（readTextFile）に渡される前に JSON-RPC エラー -32602（Invalid params）
  // で応答され、その後の正しい要求は通常どおり処理される（通信路が壊れない）ことを確認する。
  // inputController は入力ストリームに後からデータを流し込むためのハンドル。
  it('rejects malformed ACP params before dispatch and keeps the channel usable', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const responses: AnyMessage[] = [];
    const decoder = new TextDecoder();
    const readTextFile = vi.fn().mockResolvedValue({ content: 'ok' });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          responses.push(JSON.parse(decoder.decode(chunk)) as AnyMessage);
        },
      }),
      input,
    );
    const connection = new ClientSideConnection(
      () => ({
        requestPermission: vi.fn(),
        sessionUpdate: vi.fn(),
        readTextFile,
      }),
      stream,
    );

    try {
      inputController.enqueue(
        encoder.encode(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'fs/read_text_file',
            params: { sessionId: 'session', path: 42 },
          })}\n`,
        ),
      );
      await vi.waitFor(() =>
        expect(responses).toContainEqual(
          expect.objectContaining({
            id: 1,
            error: expect.objectContaining({ code: -32602 }),
          }),
        ),
      );
      expect(readTextFile).not.toHaveBeenCalled();

      inputController.enqueue(
        encoder.encode(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'fs/read_text_file',
            params: { sessionId: 'session', path: '/tmp/valid' },
          })}\n`,
        ),
      );
      await vi.waitFor(() =>
        expect(responses).toContainEqual({
          jsonrpc: '2.0',
          id: 2,
          result: { content: 'ok' },
        }),
      );
      expect(readTextFile).toHaveBeenCalledOnce();
      expect(readTextFile).toHaveBeenCalledWith({
        sessionId: 'session',
        path: '/tmp/valid',
      });
    } finally {
      inputController.close();
      await connection.closed;
    }
  });

  // 【補足】ここからはレガシーモード（limits なし）の基本動作。1 行 1 メッセージが復元されること。
  it('round-trips one message', async () => {
    const sent = message('hello', { n: 1 });
    const line = `${JSON.stringify(sent)}\n`;
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(line)]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
  });

  // 【補足】1 つのチャンクに 2 行が入っていても 2 件に分割されること。
  it('parses multiple messages from one chunk', async () => {
    const first = message('first');
    const second = message('second', { ok: true });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
      ]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([first, second]);
  });

  // 【補足】約 1MiB のメッセージを 64KiB ずつに分割して流しても、1 件に連結されて復元されること。
  it('parses a large message split across many chunks', async () => {
    const sent = message('large', { text: 'x'.repeat(1024 * 1024) });
    const bytes = encoder.encode(`${JSON.stringify(sent)}\n`);
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      chunks.push(bytes.slice(offset, offset + 64 * 1024));
    }
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream(chunks),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
  });

  // 【補足】UTF-8 で 3 バイトの '中' の途中（2 バイト目）でチャンクを切っても文字化けしないこと。
  // チャンクごとに文字列へデコードすると壊れるため、行単位でデコードする実装であることを確かめる。
  it('preserves multibyte UTF-8 characters across chunk boundaries', async () => {
    const sent = message('unicode', { text: 'a中b' });
    const bytes = encoder.encode(`${JSON.stringify(sent)}\n`);
    const split = bytes.indexOf(encoder.encode('中')[1]!);
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([bytes.slice(0, split), bytes.slice(split)]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
  });

  // 【補足】空行や CRLF（Windows の改行 \r\n）の行が無視・正しく扱われること。
  it('skips empty and CRLF lines', async () => {
    const sent = message('crlf');
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`\n\r\n${JSON.stringify(sent)}\r\n`)]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
  });

  // 【補足】レガシーモードでは不正な JSON 行を console.error に出して読み飛ばし、後続の行は処理を続ける
  // （SDK と同じ挙動）。console.error はスパイで出力を抑止しつつ、呼ばれ方を確認している。
  it('logs invalid JSON and continues with later messages', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = message('after-error');
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`{bad json}\n${JSON.stringify(sent)}\n`)]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
    expect(stderr).toHaveBeenCalledWith(
      'Failed to parse JSON message:',
      '{bad json}',
      expect.any(SyntaxError),
    );
    stderr.mockRestore();
  });

  // 【補足】入力終了（EOF）時に改行で終わっていない最後の行は、レガシーモードでは黙って捨てられること
  // （有界モードではエラーになる。後の 'rejects an incomplete final frame only on the bounded path' 参照）。
  it('drops an unterminated final line at EOF', async () => {
    const complete = message('complete');
    const partial = message('partial');
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(
          `${JSON.stringify(complete)}\n${JSON.stringify(partial)}`,
        ),
      ]),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([complete]);
  });

  // 【補足】計測フック onMessageReceived / onMessageSent に渡るバイト数が、改行（受信側は CRLF）を
  // 除いた JSON 本体のバイト数であること、送信時は末尾に '\n' が付いて書き出されることを確認する。
  it('reports received and sent payload byte counts without newlines', async () => {
    const received = message('received');
    const sent = message('sent', { value: 'ok' });
    const receivedBytes = encoder.encode(JSON.stringify(received)).byteLength;
    const sentBytes = encoder.encode(JSON.stringify(sent)).byteLength;
    const onMessageReceived = vi.fn();
    const onMessageSent = vi.fn();
    const outputChunks: Uint8Array[] = [];
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          outputChunks.push(chunk);
        },
      }),
      byteStream([encoder.encode(`${JSON.stringify(received)}\r\n`)]),
      { onMessageReceived, onMessageSent },
    );

    await expect(readAll(stream.readable)).resolves.toEqual([received]);
    await writeOne(stream.writable, sent);

    expect(onMessageReceived).toHaveBeenCalledWith(receivedBytes);
    expect(onMessageSent).toHaveBeenCalledWith(sentBytes);
    expect(new TextDecoder().decode(outputChunks[0])).toBe(
      `${JSON.stringify(sent)}\n`,
    );
  });

  // 【補足】onMessageObserved（方向・バイト数・メッセージ本体をまとめて受け取るフック）を追加しても、
  // 既存のバイト数フックは従来どおり引数 1 個で呼ばれる（互換性が崩れない）ことを確認する。
  it('reports observed sent and received messages without changing byte hooks', async () => {
    const received = message('observed-received');
    const sent = message('observed-sent', { value: 'ok' });
    const receivedBytes = encoder.encode(JSON.stringify(received)).byteLength;
    const sentBytes = encoder.encode(JSON.stringify(sent)).byteLength;
    const onMessageReceived = vi.fn();
    const onMessageSent = vi.fn();
    const onMessageObserved = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`${JSON.stringify(received)}\r\n`)]),
      { onMessageReceived, onMessageSent, onMessageObserved },
    );

    await expect(readAll(stream.readable)).resolves.toEqual([received]);
    await writeOne(stream.writable, sent);

    expect(onMessageReceived).toHaveBeenCalledWith(receivedBytes);
    expect(onMessageReceived.mock.calls[0]).toHaveLength(1);
    expect(onMessageSent).toHaveBeenCalledWith(sentBytes);
    expect(onMessageSent.mock.calls[0]).toHaveLength(1);
    expect(onMessageObserved).toHaveBeenCalledWith({
      direction: 'received',
      bytes: receivedBytes,
      message: received,
    });
    expect(onMessageObserved).toHaveBeenCalledWith({
      direction: 'sent',
      bytes: sentBytes,
      message: sent,
    });
  });

  // 【補足】フックが例外を投げても、送受信そのものは成功すること（本体の callHook() が握りつぶす）。
  // 計測処理の不具合で通信が止まるのを防ぐため。
  it('does not let hook errors break transport', async () => {
    const received = message('received');
    const sent = message('sent');
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`${JSON.stringify(received)}\n`)]),
      {
        onMessageReceived: () => {
          throw new Error('received hook failed');
        },
        onMessageSent: () => {
          throw new Error('sent hook failed');
        },
        onMessageObserved: () => {
          throw new Error('observed hook failed');
        },
      },
    );

    await expect(readAll(stream.readable)).resolves.toEqual([received]);
    await expect(writeOne(stream.writable, sent)).resolves.toBeUndefined();
  });

  // 【補足】出力先への書き込みが失敗した場合、エラーは write() の呼び出し元に伝わり、実際には送れて
  // いないので送信フックは呼ばれないことを確認する。
  it('propagates output write errors without reporting sent bytes', async () => {
    const sent = message('write-error');
    const onMessageSent = vi.fn();
    const onMessageObserved = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({
        write() {
          throw new Error('output closed');
        },
      }),
      byteStream([]),
      { onMessageSent, onMessageObserved },
    );

    await expect(writeOne(stream.writable, sent)).rejects.toThrow(
      'output closed',
    );
    expect(onMessageSent).not.toHaveBeenCalled();
    expect(onMessageObserved).not.toHaveBeenCalled();
  });

  // 【補足】ここからは有界モード。フレーム（改行込みの 1 行）がちょうど maxFrameBytes の場合は受理される
  // こと（境界値。「以下」なら可）を、チャンクを途中で分割した状態で確認する。
  it('accepts an inbound frame exactly at the configured byte limit', async () => {
    const sent = message('exact-limit');
    const frame = encoder.encode(`${JSON.stringify(sent)}\n`);
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([frame.slice(0, 3), frame.slice(3)]),
      undefined,
      limits({
        maxFrameBytes: frame.byteLength,
        maxQueuedMessages: 2,
        maxQueuedBytes: frame.byteLength * 2,
      }),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([sent]);
  });

  // 【補足】2 つの検証を行う:
  // 1. 1 つ目のフレームの最後のバイト（'\n'）と 2 つ目のフレームが同じチャンクに入っていても、
  //    行の蓄積バッファ（accumulator）がフレームごとにリセットされ、2 件とも上限内として受理される。
  // 2. フレームサイズには CR（\r）も含めて数える。上限を 1 バイト小さくすると
  //    'ndjson_frame_too_large' で通信路が閉じ、onTransportError がちょうど 1 回呼ばれる。
  it('counts CRLF and resets the bounded accumulator between frames', async () => {
    const first = message('first-crlf');
    const second = message('second-crlf');
    const firstFrame = encoder.encode(`${JSON.stringify(first)}\r\n`);
    const secondFrame = encoder.encode(`${JSON.stringify(second)}\r\n`);
    const maxFrameBytes = Math.max(
      firstFrame.byteLength,
      secondFrame.byteLength,
    );
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        firstFrame.slice(0, firstFrame.byteLength - 1),
        new Uint8Array([
          firstFrame[firstFrame.byteLength - 1]!,
          ...secondFrame,
        ]),
      ]),
      undefined,
      limits({
        maxFrameBytes,
        maxQueuedMessages: 2,
        maxQueuedBytes: maxFrameBytes * 2,
      }),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([first, second]);

    const onTransportError = vi.fn();
    const rejected = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([firstFrame]),
      { onTransportError },
      limits({ maxFrameBytes: firstFrame.byteLength - 1 }),
    );
    await expect(readAll(rejected.readable)).resolves.toEqual([]);
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ndjson_frame_too_large',
        observedBytes: firstFrame.byteLength,
      }),
    );
    expect(onTransportError).toHaveBeenCalledOnce();
  });

  // 【補足】上限を超えるフレームは、パース（JSON.parse）や受信フックの前に拒否されること、
  // エラー情報（方向・上限・実測バイト数）が onTransportError に渡ること、中身（'do-not-log' のような
  // 秘密情報になりうる値）を console.error に出さないことを確認する。
  it('rejects an oversized inbound frame before parsing or reporting it', async () => {
    const sent = message('over-limit', { secret: 'do-not-log' });
    const frame = encoder.encode(`${JSON.stringify(sent)}\n`);
    const onMessageReceived = vi.fn();
    const onTransportError = vi.fn();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([frame.slice(0, 5), frame.slice(5)]),
      { onMessageReceived, onTransportError },
      limits({ maxFrameBytes: frame.byteLength - 1 }),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([]);
    expect(onMessageReceived).not.toHaveBeenCalled();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'ndjson_frame_too_large',
        direction: 'received',
        limitBytes: frame.byteLength - 1,
        observedBytes: frame.byteLength,
      }),
    );
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  // 【補足】有界モードでは、改行で終わらない最後のフレームを黙って捨てず、
  // NdJsonIncompleteFrameError（'ndjson_incomplete_frame'）として報告すること。
  it('rejects an incomplete final frame only on the bounded path', async () => {
    const partial = encoder.encode(JSON.stringify(message('partial')));
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([partial]),
      { onTransportError },
      limits(),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([]);
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({
        name: NdJsonIncompleteFrameError.name,
        code: 'ndjson_incomplete_frame',
        observedBytes: partial.byteLength,
      }),
    );
    expect(onTransportError).toHaveBeenCalledOnce();
  });

  // 【補足】読み手（consumer）が全く読まない場合、デコード済みキューの件数上限（2 件）を超える 3 件目で
  // 背圧待ちに入り、猶予（queueSaturationGraceMs = 25ms）を過ぎると 'ndjson_queue_limit_exceeded'
  // （budget: 'decoded'）で通信路を閉じる（fail-closed）ことを確認する。受理されたのは 2 件だけ。
  it('bounds the decoded queue by message count for a stalled consumer', async () => {
    const frames = ['one', 'two', 'three']
      .map((method) => `${JSON.stringify(message(method))}\n`)
      .join('');
    const onMessageReceived = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(frames)]),
      { onMessageReceived, onTransportError },
      limits({
        maxFrameBytes: 200,
        maxQueuedMessages: 2,
        maxQueuedBytes: 200,
        queueSaturationGraceMs: 25,
      }),
    );
    await vi.waitFor(() =>
      expect(onTransportError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'ndjson_queue_limit_exceeded',
          budget: 'decoded',
        }),
      ),
    );
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onMessageReceived).toHaveBeenCalledTimes(2);
    await stream.readable.cancel();
  });

  // 【補足】件数ではなくバイト数（受信時のワイヤー上のバイト数）の上限でも同様に打ち切られること。
  // 上限が 1 件目 + 1 バイトなので 2 件目が入らない。
  it('bounds the decoded queue by retained wire bytes', async () => {
    const first = `${JSON.stringify(message('first', { text: 'x'.repeat(40) }))}\n`;
    const second = `${JSON.stringify(message('second', { text: 'y'.repeat(40) }))}\n`;
    const firstBytes = encoder.encode(first).byteLength;
    const onMessageReceived = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(first + second)]),
      { onMessageReceived, onTransportError },
      limits({
        maxFrameBytes: 200,
        maxQueuedMessages: 100,
        maxQueuedBytes: firstBytes + 1,
        queueSaturationGraceMs: 25,
      }),
    );
    await vi.waitFor(() =>
      expect(onTransportError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'ndjson_queue_limit_exceeded',
          maxQueuedBytes: firstBytes + 1,
        }),
      ),
    );
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onMessageReceived).toHaveBeenCalledOnce();
    await stream.readable.cancel();
  });

  // 【補足】一時的に遅いだけの読み手なら、キューが飽和しても即座に失敗せず背圧で待ち（ポンプが入力の
  // 読み取りを止める）、読み手が読み進めて空きができたら待っていたフレームが配送されることを確認する。
  // 飽和警告（onQueueSaturated）は 1 回だけで、通信路のエラーは発生しない。
  it('backpressures a saturated queue until a transiently slow consumer drains', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const first = message('first', { text: 'x'.repeat(120) });
    const second = message('second', { text: 'y'.repeat(120) });
    const onQueueSaturated = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onQueueSaturated, onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 5_000,
      }),
    );
    inputController.enqueue(
      encoder.encode(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
    );

    // No consumer read yet, so both frames charge the decoded queue and the
    // second one saturates it. The pump must wait instead of failing.
    //
    // 日本語
    // まだ読み手が読んでいないので、両フレームがデコード済みキューに
    // 計上され、2 つ目でキューが飽和する。ポンプは失敗せずに待たなければならない。
    await vi.waitFor(() => expect(onQueueSaturated).toHaveBeenCalledOnce());
    expect(onTransportError).not.toHaveBeenCalled();

    // Draining frees the queue; the waiting frame is then delivered.
    // 日本語訳: 読み進めるとキューが空き、待っていたフレームが配送される。
    const reader = stream.readable.getReader();
    await expect(reader.read()).resolves.toMatchObject({
      value: first,
      done: false,
    });
    inputController.close();
    await expect(reader.read()).resolves.toMatchObject({
      value: second,
      done: false,
    });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(onQueueSaturated).toHaveBeenCalledOnce();
    expect(onTransportError).not.toHaveBeenCalled();
    reader.releaseLock();
  });

  // 【補足】読み手がずっと止まったままの場合、飽和警告を 1 回出した後、猶予切れで NdJsonQueueLimitError
  // により通信路を閉じることを確認する。警告に渡る情報（必要バイト数 = 2 件目のフレーム、空きバイト数 =
  // 上限 220 − 1 件目のフレーム、上限値、猶予時間）も検証する。フレームのバイト数は改行分 +1 している。
  it('warns once before failing closed when the consumer stays stalled', async () => {
    const first = message('first', { text: 'x'.repeat(120) });
    const second = message('second', { text: 'y'.repeat(120) });
    const onQueueSaturated = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
      ]),
      { onQueueSaturated, onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 25,
      }),
    );

    await vi.waitFor(() =>
      expect(onTransportError).toHaveBeenCalledWith(
        expect.any(NdJsonQueueLimitError),
      ),
    );
    expect(onQueueSaturated).toHaveBeenCalledOnce();
    const firstFrameBytes =
      encoder.encode(JSON.stringify(first)).byteLength + 1;
    const secondFrameBytes =
      encoder.encode(JSON.stringify(second)).byteLength + 1;
    expect(onQueueSaturated).toHaveBeenCalledWith({
      requiredBytes: secondFrameBytes,
      availableBytes: 220 - firstFrameBytes,
      maxQueuedMessages: 2,
      maxQueuedBytes: 220,
      graceMs: 25,
    });
    await stream.readable.cancel();
  });

  // 【補足】飽和警告は「エピソード」（飽和してからキューが完全に空になるまで）ごとに 1 回であることを
  // 確認する。1 回目のエピソードでは 2 件目・3 件目が続けて飽和しても警告は 1 回。全部読んで空にした後、
  // 再び飽和すると 2 回目の警告が出る。猶予は 5 秒と長くし、途中で失敗しないようにしている。
  it('warns once per saturation episode, not once per saturating frame', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const frames = [
      message('first', { text: 'x'.repeat(120) }),
      message('second', { text: 'y'.repeat(120) }),
      message('third', { text: 'z'.repeat(120) }),
    ];
    const onQueueSaturated = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onQueueSaturated, onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 3,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 5_000,
      }),
    );
    inputController.enqueue(
      encoder.encode(
        frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      ),
    );

    // Frame one fits; frames two and three each saturate before the queue
    // fully drains, but only the first saturation of the episode warns.
    //
    // 日本語
    // 1 件目は収まる。2 件目と 3 件目はキューが空になる前にそれぞれ
    // 飽和させるが、警告するのはそのエピソードの最初の飽和だけ。
    await vi.waitFor(() => expect(onQueueSaturated).toHaveBeenCalledOnce());
    const reader = stream.readable.getReader();
    for (const frame of frames) {
      await expect(reader.read()).resolves.toMatchObject({
        value: frame,
        done: false,
      });
    }

    const nextFrames = [
      message('fourth', { text: 'a'.repeat(120) }),
      message('fifth', { text: 'b'.repeat(120) }),
    ];
    inputController.enqueue(
      encoder.encode(
        nextFrames.map((frame) => `${JSON.stringify(frame)}\n`).join(''),
      ),
    );
    await vi.waitFor(() => expect(onQueueSaturated).toHaveBeenCalledTimes(2));
    for (const frame of nextFrames) {
      await expect(reader.read()).resolves.toMatchObject({
        value: frame,
        done: false,
      });
    }
    inputController.close();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(onQueueSaturated).toHaveBeenCalledTimes(2);
    expect(onTransportError).not.toHaveBeenCalled();
    reader.releaseLock();
  });

  // 【補足】背圧で待っている最中に読み手側が cancel() した場合、待っていたポンプが起こされて終了し、
  // 入力ストリームのロックが解放されること、その後猶予時間（200ms）を過ぎても遅れて通信路エラーが
  // 報告されない（キャンセルは正常な終了であってエラーではない）ことを確認する。
  it('cancel while backpressured wakes the pump without a transport error', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const first = message('first', { text: 'x'.repeat(120) });
    const second = message('second', { text: 'y'.repeat(120) });
    const onQueueSaturated = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onQueueSaturated, onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 200,
      }),
    );
    inputController.enqueue(
      encoder.encode(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
    );
    await vi.waitFor(() => expect(onQueueSaturated).toHaveBeenCalledOnce());

    await stream.readable.cancel();
    await vi.waitFor(() => expect(input.locked).toBe(false), { timeout: 100 });
    // Keep checking past the grace window for a late transport error.
    // 日本語訳: 遅れて通信路エラーが出ないか、猶予時間を過ぎるまで確認を続ける。
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(onTransportError).not.toHaveBeenCalled();
  });

  // 【補足】Node.js の setTimeout は 2^31 − 1 ミリ秒（約 24.8 日）を超える値を渡すと 1ms に丸められて
  // すぐ発火してしまう。猶予に 2^31 を指定しても、タイマーには上限値 2_147_483_647 が渡される
  // （＝即座に失敗しない）ことを setTimeout のスパイで確認する。
  it('caps the queue-space timer at the Node timeout maximum', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const onQueueSaturated = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onQueueSaturated },
      limits({
        maxQueuedMessages: 2,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 2_147_483_648,
      }),
    );
    const first = message('first', { text: 'x'.repeat(120) });
    const second = message('second', { text: 'y'.repeat(120) });
    inputController.enqueue(
      encoder.encode(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`),
    );

    try {
      await vi.waitFor(() => expect(onQueueSaturated).toHaveBeenCalledOnce());
      expect(setTimeoutSpy.mock.calls.map((call) => call[1])).toContain(
        2_147_483_647,
      );
    } finally {
      await stream.readable.cancel();
      setTimeoutSpy.mockRestore();
    }
  });

  // 【補足】キューのバイト上限（220）より大きいフレームは、待っても絶対に入らないので、背圧待ちや
  // 飽和警告をせず即座に NdJsonQueueLimitError で失敗することを確認する。
  it('fails immediately for a frame that can never fit, without the saturation warning', async () => {
    const big = message('big', { text: 'x'.repeat(300) });
    const onQueueSaturated = vi.fn();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`${JSON.stringify(big)}\n`)]),
      { onQueueSaturated, onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 220,
        queueSaturationGraceMs: 5_000,
      }),
    );

    await vi.waitFor(() =>
      expect(onTransportError).toHaveBeenCalledWith(
        expect.any(NdJsonQueueLimitError),
      ),
    );
    expect(onQueueSaturated).not.toHaveBeenCalled();
    await stream.readable.cancel();
  });

  it('keeps the default grace window under the liveness probe timeout', () => {
    // The channel liveness probe's response travels over this same stream, so
    // a pump parked on backpressure cannot answer it. At or above parity a
    // saturation episode burns a probe, and two episodes inside two probe
    // intervals tear the channel down as a liveness timeout — the outage the
    // grace window exists to prevent, reported as the wrong cause.
    //
    // 日本語
    // チャネルの生存確認（liveness probe）の応答はこの同じストリームを通るので、背圧で止まっている
    // ポンプは応答できない。猶予が probe のタイムアウト以上だと、飽和エピソード 1 回で probe を 1 回
    // 失敗させ、probe 間隔 2 回分の中でエピソードが 2 回起きると生存確認のタイムアウトとしてチャネルが
    // 破棄される — 猶予時間が防ぐはずの障害が、誤った原因で報告されてしまう。
    // 【補足】このテストは定数同士の大小関係（channel-liveness.ts の値との関係）を固定する回帰防止。
    expect(NDJSON_QUEUE_SATURATION_GRACE_MS).toBeLessThan(
      CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(NDJSON_QUEUE_SATURATION_GRACE_MS).toBeLessThan(
      CHANNEL_LIVENESS_INTERVAL_MS,
    );
  });

  // 【補足】猶予に 0 以下を指定すると、ndJsonStream() の生成時点で RangeError になることを確認する
  // （validateNdJsonStreamLimits() による設定値の検証）。
  it('rejects a non-positive queueSaturationGraceMs', () => {
    expect(() =>
      ndJsonStream(
        new WritableStream<Uint8Array>(),
        byteStream([]),
        undefined,
        limits({ queueSaturationGraceMs: 0 }),
      ),
    ).toThrow(RangeError);
  });

  // 【補足】受信リクエスト台帳（inbound_request）の上限を検証する。相手から terminal/create 要求が
  // setInterval で次々に届くが、こちらの応答の書き込み（outputWrite の 1 回目）がブロックされている
  // ため応答できず、未応答の要求が溜まる。上限（2 件）を超えた 3 件目で
  // 'ndjson_queue_limit_exceeded'（budget: 'inbound_request'）となり、入力の cancel が呼ばれ、
  // ACP の接続（connection.closed）は例外なく閉じることを確認する。
  // `() => ({}) as never` はハンドラーを持たない空のクライアント実装を型チェックを外して渡す書き方。
  it('bounds requests retained by the ACP SDK while responses are blocked', async () => {
    const cancel = vi.fn();
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    let nextRequestId = 1;
    let timer: ReturnType<typeof setInterval> | undefined;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
        timer = setInterval(() => {
          if (nextRequestId > 3) {
            clearInterval(timer);
            return;
          }
          const request = {
            jsonrpc: '2.0',
            id: nextRequestId++,
            method: 'terminal/create',
            params: { command: 'true', sessionId: 'session' },
          };
          inputController.enqueue(
            encoder.encode(`${JSON.stringify(request)}\n`),
          );
        }, 0);
      },
      cancel,
    });
    let releaseFirstWrite!: () => void;
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let writeCount = 0;
    const outputWrite = vi.fn(() => {
      writeCount++;
      return writeCount === 1 ? firstWriteBlocked : Promise.resolve();
    });
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({ write: outputWrite }),
      input,
      { onTransportError },
      limits({
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 4096,
        queueSaturationGraceMs: 25,
      }),
    );
    const connection = new ClientSideConnection(() => ({}) as never, stream);

    await vi.waitFor(() =>
      expect(onTransportError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'ndjson_queue_limit_exceeded',
          budget: 'inbound_request',
        }),
      ),
    );
    clearInterval(timer);
    expect(nextRequestId).toBe(4);
    expect(outputWrite).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    await expect(connection.closed).resolves.toBeUndefined();
    releaseFirstWrite();
  });

  // 【補足】有界モードでのパース失敗ログは、入力そのものやパーサーのエラーメッセージ（入力の一部を
  // 含みうる）を出さず、種別・バイト数・SHA-256 ダイジェスト・payloadOmitted: true だけを出すことを
  // 確認する。ログからの秘密情報漏えいを防ぐための仕様。
  it('keeps bounded parse-error logs free of input and parser text', async () => {
    const payload = '{"secret":"do-not-echo"';
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`${payload}\n`)]),
      { onTransportError },
      limits(),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([]);
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_parse_error' }),
    );
    expect(stderr).toHaveBeenCalledWith('Failed to parse JSON message:', {
      errorKind: 'ndjson_parse_error',
      bytes: encoder.encode(payload).byteLength,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      payloadOmitted: true,
    });
    expect(JSON.stringify(stderr.mock.calls)).not.toContain('do-not-echo');
    stderr.mockRestore();
  });

  // 【補足】JSON としては正しいが JSON-RPC 2.0 の形として不正なもの（method も id も無い、配列、
  // スカラー、jsonrpc が '1.0'、result/error の無い応答、要求していない id 99 への応答）がそれぞれ
  // 'ndjson_invalid_message' で拒否され、受信フックに渡らず、ログにペイロードが出ないことを確認する。
  it('rejects malformed JSON-RPC envelopes without logging their payloads', async () => {
    const invalidLines = [
      JSON.stringify({ jsonrpc: '2.0', secret: 'object-secret' }),
      JSON.stringify(['array-secret']),
      JSON.stringify('scalar-secret'),
      JSON.stringify({
        jsonrpc: '1.0',
        method: 'bad',
        secret: 'version-secret',
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 1, secret: 'response-secret' }),
      JSON.stringify({ jsonrpc: '2.0', id: 99, result: 'unknown-response' }),
    ];
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onMessageReceived = vi.fn();
    for (const line of invalidLines) {
      const onTransportError = vi.fn();
      const stream = ndJsonStream(
        new WritableStream<Uint8Array>(),
        byteStream([encoder.encode(`${line}\n`)]),
        { onMessageReceived, onTransportError },
        limits({ maxQueuedMessages: 8, maxQueuedBytes: 8192 }),
      );
      await expect(readAll(stream.readable)).resolves.toEqual([]);
      expect(onTransportError).toHaveBeenCalledOnce();
      expect(onTransportError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'ndjson_invalid_message' }),
      );
    }
    expect(onMessageReceived).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(invalidLines.length);
    for (const call of stderr.mock.calls) {
      expect(call).toEqual([
        'Failed to parse JSON message:',
        {
          errorKind: 'ndjson_invalid_message',
          bytes: expect.any(Number),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
          payloadOmitted: true,
        },
      ]);
    }
    expect(JSON.stringify(stderr.mock.calls)).not.toMatch(/-secret/u);
    stderr.mockRestore();
  });

  // 【補足】JSON-RPC の id は数値だけでなく文字列も許される。長さ上限内の文字列 id の要求が受理されること。
  it('accepts bounded JSON-RPC string ids', async () => {
    const request = {
      jsonrpc: '2.0',
      id: 'request-1',
      method: 'client/request',
      params: { ok: true },
    } satisfies AnyMessage;
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(`${JSON.stringify(request)}\n`)]),
      undefined,
      limits(),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([request]);
  });

  // 【補足】応答は、こちらが送った要求（送信リクエスト台帳に記録された id）に対するものだけ受理される。
  // 先に id 'owned-request' の要求を書き込んでおくと、同じ id の応答が受理されることを確認する。
  it('accepts a string response id only when an outbound request owns it', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      undefined,
      limits(),
    );
    const writer = stream.writable.getWriter();
    await writer.write({
      jsonrpc: '2.0',
      id: 'owned-request',
      method: 'agent/request',
      params: {},
    });
    const response = {
      jsonrpc: '2.0',
      id: 'owned-request',
      result: { ok: true },
    } satisfies AnyMessage;
    inputController.enqueue(encoder.encode(`${JSON.stringify(response)}\n`));
    inputController.close();

    await expect(readAll(stream.readable)).resolves.toEqual([response]);
    writer.releaseLock();
  });

  // 【補足】自分が送った要求（session/load）への応答であれば、JSON 構造の上限（配列長 4096 など）を超える
  // 大きな応答（要素 4097 個）でも受理されることを確認する。セッション履歴の読み込みのような正当な
  // 大量データを拒否しないための例外扱い。
  it('allows an owned bulk response beyond inbound structure limits', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      undefined,
      limits({ maxFrameBytes: 128_000, maxQueuedBytes: 128_000 }),
    );
    const writer = stream.writable.getWriter();
    await writer.write({
      jsonrpc: '2.0',
      id: 41,
      method: 'session/load',
      params: {},
    });
    const response = {
      jsonrpc: '2.0',
      id: 41,
      result: { updates: Array.from({ length: 4_097 }, () => null) },
    } satisfies AnyMessage;
    inputController.enqueue(encoder.encode(`${JSON.stringify(response)}\n`));
    inputController.close();

    await expect(readAll(stream.readable)).resolves.toEqual([response]);
    writer.releaseLock();
  });

  // 【補足】相手からの要求の params がノード数上限（10 000）を超える場合は 'ndjson_invalid_message' で
  // 拒否されること、しかも検査の過程で Object.values() のような値の配列を作らない（巨大な中間配列で
  // メモリを消費しない）ことを、Object.values のスパイで確認する。
  it('rejects oversized request structures without materializing values', async () => {
    const params = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, index) => [`k${index}`, index]),
    );
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'client/request',
      params,
    } satisfies AnyMessage;
    const line = `${JSON.stringify(request)}\n`;
    const onTransportError = vi.fn();
    const valuesSpy = vi.spyOn(Object, 'values');
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode(line)]),
      { onTransportError },
      limits({ maxFrameBytes: 256_000, maxQueuedBytes: 256_000 }),
    );

    await expect(readAll(stream.readable)).resolves.toEqual([]);
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_invalid_message' }),
    );
    expect(valuesSpy).not.toHaveBeenCalled();
    valuesSpy.mockRestore();
  });

  // 【補足】構造上限を超える session/update 通知でも、「最新値勝ち（latest-wins）」の種類
  // （available_commands_update など。次の通知で丸ごと置き換わる）は通信路を閉じずにその 1 件だけを
  // 捨て、後続のメッセージは処理を続けることを確認する。捨てた通知は受信フックや受信検証関数
  // （第 5 引数 validateInboundMessage）にも渡らず、ログにも本文（'do-not-log-skill-body'）を出さない。
  it('drops an oversized available_commands_update notification and keeps the stream open', async () => {
    const availableSkillDetails = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, index) => [
        `skill-${index}`,
        index === 0 ? 'do-not-log-skill-body' : index,
      ]),
    );
    const oversized = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: { availableSkillDetails },
        },
      },
    } satisfies AnyMessage;
    const later = message('after-oversized', { ok: true });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onTransportError = vi.fn();
    const onMessageReceived = vi.fn();
    const validateInboundMessage = vi.fn((_message: AnyMessage) => true);
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(
          `${JSON.stringify(oversized)}\n${JSON.stringify(later)}\n`,
        ),
      ]),
      { onTransportError, onMessageReceived },
      limits({ maxFrameBytes: 512_000, maxQueuedBytes: 512_000 }),
      validateInboundMessage,
    );

    await expect(readAll(stream.readable)).resolves.toEqual([later]);
    expect(onTransportError).not.toHaveBeenCalled();
    expect(onMessageReceived).toHaveBeenCalledOnce();
    expect(validateInboundMessage).toHaveBeenCalledTimes(1);
    expect(validateInboundMessage.mock.calls[0]?.[0]).toEqual(later);
    expect(stderr).toHaveBeenCalledWith(
      'Dropped oversized JSON-RPC notification:',
      {
        errorKind: 'ndjson_oversized_notification',
        method: 'session/update',
        bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        payloadOmitted: true,
      },
    );
    expect(JSON.stringify(stderr.mock.calls)).not.toContain(
      'do-not-log-skill-body',
    );
    stderr.mockRestore();
  });

  // 【補足】一方、tool_call_update のように内容（content）を運ぶ通知は、1 件でも捨てると表示内容が
  // 欠けて回復できないため、上限超過なら通信路ごと閉じる（fail-closed）ことを確認する。後続の
  // メッセージも配送されない。
  it('fails closed on an oversized content-bearing session/update notification', async () => {
    const toolCallContent = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, index) => [
        `part-${index}`,
        index === 0 ? 'do-not-log-tool-body' : index,
      ]),
    );
    const oversized = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          content: toolCallContent,
        },
      },
    } satisfies AnyMessage;
    const later = message('after-oversized', { ok: true });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onTransportError = vi.fn();
    const onMessageReceived = vi.fn();
    const validateInboundMessage = vi.fn((_message: AnyMessage) => true);
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(
          `${JSON.stringify(oversized)}\n${JSON.stringify(later)}\n`,
        ),
      ]),
      { onTransportError, onMessageReceived },
      limits({ maxFrameBytes: 512_000, maxQueuedBytes: 512_000 }),
      validateInboundMessage,
    );

    await expect(readAll(stream.readable)).resolves.toEqual([]);
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_invalid_message' }),
    );
    expect(onMessageReceived).not.toHaveBeenCalled();
    expect(validateInboundMessage).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith('Failed to parse JSON message:', {
      errorKind: 'ndjson_invalid_message',
      bytes: expect.any(Number),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      payloadOmitted: true,
    });
    expect(JSON.stringify(stderr.mock.calls)).not.toContain(
      'do-not-log-tool-body',
    );
    stderr.mockRestore();
  });

  // 【補足】ACP SDK の ClientSideConnection と組み合わせても、過大な最新値勝ち通知を捨てた後で接続が
  // 中断（connection.signal.aborted）されず、後続の拡張通知（extNotification）が届くことを確認する。
  it('does not abort the ACP connection after dropping an oversized notification', async () => {
    const oversized = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: {
            availableSkillDetails: Object.fromEntries(
              Array.from({ length: 10_001 }, (_, index) => [
                `skill-${index}`,
                index,
              ]),
            ),
          },
        },
      },
    } satisfies AnyMessage;
    const later = message('after-oversized', { ok: true });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onTransportError = vi.fn();
    const notifications = vi.fn();
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onTransportError },
      limits({ maxFrameBytes: 512_000, maxQueuedBytes: 512_000 }),
    );
    const connection = new ClientSideConnection(
      () =>
        ({
          extNotification: async (method: string, params: unknown) => {
            notifications(method, params);
          },
        }) as never,
      stream,
    );

    inputController.enqueue(encoder.encode(`${JSON.stringify(oversized)}\n`));
    inputController.enqueue(encoder.encode(`${JSON.stringify(later)}\n`));

    await vi.waitFor(() =>
      expect(notifications).toHaveBeenCalledWith('after-oversized', {
        ok: true,
      }),
    );
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(onTransportError).not.toHaveBeenCalled();
    expect(connection.signal.aborted).toBe(false);
    expect(stderr).toHaveBeenCalledWith(
      'Dropped oversized JSON-RPC notification:',
      expect.objectContaining({
        errorKind: 'ndjson_oversized_notification',
        method: 'session/update',
      }),
    );

    inputController.close();
    await expect(connection.closed).resolves.toBeUndefined();
    expect(onTransportError).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  // 【補足】こちらの要求の書き込み（write）がまだ完了していない間に、相手からその応答が届くことがある
  // （パイプでは書き込み完了の通知より相手の応答の方が早いことがある）。その場合でも、書き込み開始
  // 時点で送信リクエスト台帳に記録されているため、応答が「要求していない応答」として拒否されない
  // ことを確認する。
  it('accepts a matching response before local write completion', async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    let finishWrite!: () => void;
    const writeFinished = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const response = {
      jsonrpc: '2.0',
      id: 7,
      result: { ok: true },
    } satisfies AnyMessage;
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({
        write() {
          inputController.enqueue(
            encoder.encode(`${JSON.stringify(response)}\n`),
          );
          inputController.close();
          return writeFinished;
        },
      }),
      input,
      { onTransportError },
      limits(),
    );
    const writer = stream.writable.getWriter();
    const write = writer.write({
      jsonrpc: '2.0',
      id: 7,
      method: 'agent/request',
      params: {},
    });

    await expect(readAll(stream.readable)).resolves.toEqual([response]);
    expect(onTransportError).not.toHaveBeenCalled();
    finishWrite();
    await write;
    writer.releaseLock();
  });

  // 【補足】送信リクエスト台帳（outbound_request）の上限を検証する。応答が返らない要求を 2 件送った後、
  // 3 件目の書き込みが 'ndjson_queue_limit_exceeded'（budget: 'outbound_request'）で reject されることを確認する。
  it('bounds outbound requests that never receive a response', async () => {
    const input = new ReadableStream<Uint8Array>();
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      { onTransportError },
      limits({ maxQueuedMessages: 2, maxQueuedBytes: 4096 }),
    );
    const writer = stream.writable.getWriter();
    await writer.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'agent/request',
      params: {},
    });
    await writer.write({
      jsonrpc: '2.0',
      id: 2,
      method: 'agent/request',
      params: {},
    });

    await expect(
      writer.write({
        jsonrpc: '2.0',
        id: 3,
        method: 'agent/request',
        params: {},
      }),
    ).rejects.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
      budget: 'outbound_request',
    });
    expect(onTransportError).toHaveBeenCalledOnce();
    writer.releaseLock();
    await stream.readable.cancel();
  });

  // 【補足】ログを肥大化させうるプロトコル上のスカラー値（非常に長いメソッド名、要求していない文字列 id、
  // 非常に長いエラーメッセージ）を、ACP SDK に渡す前に拒否することを確認する。SDK がそれらを
  // ログに出すと秘密情報やログの膨張につながるため。console.error の出力は util.format で文字列化して
  // 実際に表示される内容を検査している。
  it('rejects log-amplifying protocol scalars before ACP SDK dispatch', async () => {
    const renderedErrors: string[] = [];
    const stderr = vi.spyOn(console, 'error').mockImplementation((...args) => {
      renderedErrors.push(format(...args));
    });
    const invalidLines = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: `unknown/${'SECRET_METHOD'.repeat(100)}`,
        params: {},
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'SECRET_ID',
        result: {},
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        error: {
          code: -32603,
          message: 'SECRET_ERROR'.repeat(100),
        },
      }),
    ];
    const onMessageReceived = vi.fn();
    for (const line of invalidLines) {
      const onTransportError = vi.fn();
      const stream = ndJsonStream(
        new WritableStream<Uint8Array>(),
        byteStream([encoder.encode(`${line}\n`)]),
        { onMessageReceived, onTransportError },
        limits({ maxFrameBytes: 4096, maxQueuedBytes: 16_384 }),
      );
      const connection = new ClientSideConnection(() => ({}) as never, stream);
      await expect(connection.closed).resolves.toBeUndefined();
      expect(onTransportError).toHaveBeenCalledOnce();
      expect(onTransportError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'ndjson_invalid_message' }),
      );
    }
    expect(onMessageReceived).not.toHaveBeenCalled();
    expect(renderedErrors).toHaveLength(invalidLines.length);
    expect(renderedErrors.join('\n')).toContain('ndjson_invalid_message');
    expect(renderedErrors.join('\n')).not.toMatch(
      /SECRET_METHOD|SECRET_ID|SECRET_ERROR/u,
    );
    stderr.mockRestore();
  });

  // 【補足】送信側のフレームサイズは末尾の改行を含めて数えることを確認する。本体 + 1 バイトを上限にすると
  // 送信でき、本体ちょうどを上限にすると 'ndjson_frame_too_large'（direction: 'sent'）で失敗する。
  it('checks outbound frame bytes including the newline', async () => {
    const sent = message('outbound-exact');
    const payloadBytes = encoder.encode(JSON.stringify(sent)).byteLength;
    const outputChunks: Uint8Array[] = [];
    const exact = ndJsonStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          outputChunks.push(chunk);
        },
      }),
      byteStream([]),
      undefined,
      limits({ maxFrameBytes: payloadBytes + 1 }),
    );
    await expect(writeOne(exact.writable, sent)).resolves.toBeUndefined();
    expect(outputChunks[0]?.byteLength).toBe(payloadBytes + 1);

    const onTransportError = vi.fn();
    const rejected = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([]),
      { onTransportError },
      limits({ maxFrameBytes: payloadBytes }),
    );
    await expect(writeOne(rejected.writable, sent)).rejects.toMatchObject({
      code: 'ndjson_frame_too_large',
      direction: 'sent',
      observedBytes: payloadBytes + 1,
    });
    expect(onTransportError).toHaveBeenCalledOnce();
  });

  // 【補足】循環参照や BigInt（1n）を含むメッセージは JSON.stringify が TypeError を投げる。その場合、
  // write() が TypeError で reject され、onTransportError もちょうど 1 回だけ呼ばれることを確認する
  // （二重報告しない）。
  it('reports bounded outbound serialization failures exactly once', async () => {
    const cyclic: Record<string, unknown> = {
      jsonrpc: '2.0',
      method: 'cyclic',
    };
    cyclic['self'] = cyclic;
    const invalidMessages = [
      cyclic,
      { jsonrpc: '2.0', method: 'bigint', params: { value: 1n } },
    ];

    for (const invalid of invalidMessages) {
      const onTransportError = vi.fn();
      const stream = ndJsonStream(
        new WritableStream<Uint8Array>(),
        byteStream([]),
        { onTransportError },
        limits(),
      );

      await expect(
        writeOne(stream.writable, invalid as unknown as AnyMessage),
      ).rejects.toBeInstanceOf(TypeError);
      expect(onTransportError).toHaveBeenCalledOnce();
      expect(onTransportError).toHaveBeenCalledWith(expect.any(TypeError));
    }
  });

  // 【補足】行の途中（改行待ち）で読み手が cancel() した場合、入力ストリームにもキャンセル理由が伝わり、
  // ロックが解放されることを確認する（子プロセスの stdout を手放せるようにするため）。
  it('cancels and unlocks bounded input during frame assembly', async () => {
    const cancel = vi.fn();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"partial":'));
      },
      cancel,
    });
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      input,
      undefined,
      limits(),
    );

    await stream.readable.cancel('test cancellation');

    expect(cancel).toHaveBeenCalledWith('test cancellation');
    await vi.waitFor(() => expect(input.locked).toBe(false));
  });

  // 【補足】受信側の致命的エラー（ここではフレーム上限超過）が起きると、ACP の接続は中断状態
  // （signal.aborted = true）になるが、connection.closed は reject されず正常に解決されることを確認する。
  it('closes the ACP SDK connection without rejecting on inbound fatal', async () => {
    const onTransportError = vi.fn();
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([encoder.encode('x'.repeat(17))]),
      { onTransportError },
      limits({ maxFrameBytes: 16 }),
    );
    const connection = new ClientSideConnection(() => ({}) as never, stream);

    await expect(connection.closed).resolves.toBeUndefined();
    expect(connection.signal.aborted).toBe(true);
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_frame_too_large' }),
    );
  });

  // 【補足】同じチャンク内で、正常な 2 件の後に上限超過のデータが続く場合でも、先に受理された 2 件は
  // 順番どおり配送されてから通信路が閉じることを確認する（エラーの前の正常なデータを失わない）。
  it('delivers complete admitted frames before a later inbound fatal', async () => {
    const notifications = vi.fn();
    const onTransportError = vi.fn();
    const first = message('prefix-one', { n: 1 });
    const second = message('prefix-two', { n: 2 });
    const maxFrameBytes = 128;
    const input = encoder.encode(
      `${JSON.stringify(first)}\n${JSON.stringify(second)}\n${'x'.repeat(maxFrameBytes + 1)}`,
    );
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([input]),
      { onTransportError },
      limits({
        maxFrameBytes,
        maxQueuedMessages: 4,
        maxQueuedBytes: maxFrameBytes * 4,
      }),
    );
    const connection = new ClientSideConnection(
      () =>
        ({
          extNotification: async (method: string, params: unknown) => {
            notifications(method, params);
          },
        }) as never,
      stream,
    );

    await expect(connection.closed).resolves.toBeUndefined();
    expect(notifications.mock.calls).toEqual([
      ['prefix-one', { n: 1 }],
      ['prefix-two', { n: 2 }],
    ]);
    expect(onTransportError).toHaveBeenCalledOnce();
    expect(onTransportError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'ndjson_frame_too_large' }),
    );
  });

  // 【補足】ACP SDK はハンドラーの無い要求などでエラーを console.error に出すが、その際メッセージ本体も
  // 出力する。有界モードではメッセージに util.inspect.custom を仕込んで表示を伏せるため、ログに
  // 'payloadOmitted: true' が出て、params 内の秘密情報が出ないことを確認する。
  it('redacts bounded valid messages when the ACP SDK logs handler errors', async () => {
    const renderedErrors: string[] = [];
    const stderr = vi.spyOn(console, 'error').mockImplementation((...args) => {
      renderedErrors.push(format(...args));
    });
    const input = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'unknown/request',
        params: { secret: 'unknown-secret' },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'session/request_permission',
        params: { secret: 'params-secret' },
      },
    ];
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>(),
      byteStream([
        encoder.encode(
          `${input.map((value) => JSON.stringify(value)).join('\n')}\n`,
        ),
      ]),
      undefined,
      limits({ maxQueuedMessages: 4, maxQueuedBytes: 4096 }),
    );
    const connection = new ClientSideConnection(() => ({}) as never, stream);

    await expect(connection.closed).resolves.toBeUndefined();
    await vi.waitFor(() => expect(renderedErrors).toHaveLength(2));
    expect(renderedErrors.join('\n')).toContain('payloadOmitted: true');
    expect(renderedErrors.join('\n')).not.toMatch(
      /unknown-secret|params-secret/u,
    );
    stderr.mockRestore();
  });
});
