/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveStreamUrl, openVoiceStream } from './voice-stream-session.js';

// 【補足】このファイルの役割: voice-stream-session.ts のテスト。openVoiceStream() は DashScope の
// タスク型リアルタイム音声認識（fun-asr / paraformer の *-realtime モデル）へ WebSocket で接続し、
// 1. 接続（open）→ run-task 送信 → サーバーから 'task-started' を受けたらセッションを返す
// 2. pushAudio() で録音中の音声（PCM）をバイナリ送信
// 3. 'result-generated' で認識結果（文単位）を受け取る
// 4. finish() で finish-task を送り、'task-finished' を待って最終テキストを返す
// という手順を実装している。ここでは実際の WebSocket の代わりに FakeSocket を注入し、
// サーバーからのイベントを emit で再現して、URL 導出・異常切断・中断・バックプレッシャー・タイムアウト・
// サーバーエラーの無害化（sanitize）を検証する。

// 【補足】ws ライブラリの WebSocket を模した最小限の偽オブジェクト。送信データを sent に記録し、
// on() で登録されたハンドラを emit() で呼び出せる。readyState 3 は CLOSED を意味する。
// bufferedAmount は「まだ送信されずに溜まっているバイト数」で、バックプレッシャーのテストに使う。
class FakeSocket {
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly handlers = new Map<
    string,
    Array<(...args: unknown[]) => void>
  >();

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  on(event: string, cb: (...args: unknown[]) => void): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(cb);
    this.handlers.set(event, handlers);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(...args);
    }
  }
}

// 【補足】セッション開始ヘルパー: openVoiceStream() を呼んだ直後に、サーバー側の 'open' と
// 'task-started' メッセージを偽装して、セッションが確立した状態の Promise を返す。
// emit('message', data, false) の第 3 引数 false は ws の isBinary（テキストメッセージである）を表す。
function startSession(
  socket: FakeSocket,
  callbacks: Parameters<typeof openVoiceStream>[1] = {},
) {
  const sessionPromise = openVoiceStream(
    {
      baseUrl: 'https://dashscope.example/v1',
      model: 'paraformer-realtime-v2',
    },
    callbacks,
    { createWebSocket: () => socket },
  );
  socket.emit('open');
  socket.emit(
    'message',
    JSON.stringify({ header: { event: 'task-started' } }),
    false,
  );
  return sessionPromise;
}

describe('voice-stream-session', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】設定の baseUrl（OpenAI 互換の HTTP エンドポイント）から WebSocket の URL を導出する。
  // https → wss、http → ws に変え、末尾の `compatible-mode/v1` や `v1` を `api-ws/v1/inference` に置き換える。
  // パスの前半（/dashscope のようなプロキシ用の接頭辞）は保持されることを確認する。
  it('derives websocket URLs from https/http base URLs with path prefixes', () => {
    expect(
      deriveStreamUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    ).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/inference');
    expect(deriveStreamUrl('http://localhost:8080/dashscope/v1')).toBe(
      'ws://localhost:8080/dashscope/api-ws/v1/inference',
    );
  });

  // 【補足】finish() 待ちの途中で接続が切れたら、永遠に待たずにエラーで失敗することを確認する。
  it('rejects finish when the task stream closes unexpectedly', async () => {
    const socket = new FakeSocket();
    const session = await startSession(socket);

    const transcriptPromise = session.finish();
    socket.emit('close');

    await expect(transcriptPromise).rejects.toThrow(
      'Voice stream connection closed unexpectedly.',
    );
  });

  // 【補足】録音中（finish() 前）に切断された場合も、onError コールバックで即座に UI へ知らせる
  // （「文字起こしが不完全かもしれない」と表示するため）。
  it('notifies immediately when the task stream closes while recording', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    await startSession(socket, { onError });

    socket.emit('close');

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          'Voice stream connection closed unexpectedly. Transcript may be incomplete.',
      }),
    );
  });

  // 【補足】途中の確定済みテキスト（'hello world'）があっても、task-finished 前に切断されたら
  // 部分結果を正常結果として返さずエラーにする（不完全な文字起こしを黙って採用しないため）。
  it('rejects committed transcript when the stream closes before task-finished', async () => {
    const socket = new FakeSocket();
    const session = await startSession(socket);

    socket.emit(
      'message',
      JSON.stringify({
        header: { event: 'result-generated' },
        payload: {
          output: { sentence: { text: 'hello world', sentence_end: true } },
        },
      }),
      false,
    );

    const transcriptPromise = session.finish();
    socket.emit('close');

    await expect(transcriptPromise).rejects.toThrow(
      'Voice stream connection closed unexpectedly.',
    );
  });

  // 【補足】プロトコル上ありえない順序（開始前に終了）を受け取ったら、接続確立を失敗扱いにする。
  it('rejects when task-finished arrives before task-started', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openVoiceStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'paraformer-realtime-v2',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit('open');
    socket.emit(
      'message',
      JSON.stringify({ header: { event: 'task-finished' } }),
      false,
    );

    await expect(sessionPromise).rejects.toThrow(
      'Voice stream finished before it started.',
    );
  });

  // 【補足】中断シグナル（AbortSignal）の検証。接続確立中・確立後のどちらで中断しても、
  // ソケットを閉じ（readyState 3）、待っている Promise を 'Voice stream opening was aborted.' で reject する。
  it('aborts an upstream connection while it is opening', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const sessionPromise = openVoiceStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'paraformer-realtime-v2',
      },
      {},
      {
        createWebSocket: () => socket,
        abortSignal: controller.signal,
      },
    );

    controller.abort();

    await expect(sessionPromise).rejects.toThrow(
      'Voice stream opening was aborted.',
    );
    expect(socket.readyState).toBe(3);
  });

  it('aborts an established upstream connection', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const sessionPromise = openVoiceStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'paraformer-realtime-v2',
      },
      {},
      {
        createWebSocket: () => socket,
        abortSignal: controller.signal,
      },
    );
    socket.emit('open');
    socket.emit(
      'message',
      JSON.stringify({ header: { event: 'task-started' } }),
      false,
    );
    const session = await sessionPromise;

    controller.abort();

    expect(socket.readyState).toBe(3);
    await expect(session.finish()).rejects.toThrow(
      'Voice stream opening was aborted.',
    );
  });

  // 【補足】サーバーが finish() 呼び出しより先に task-finished を送ってきても、結果を保持しておき
  // finish() ですぐ返せることを確認する。完了時に abort リスナーを外す（リーク防止）ことも検証している。
  it('resolves finish when task-finished arrives before finish is called', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const removeAbortListener = vi.spyOn(
      controller.signal,
      'removeEventListener',
    );
    const sessionPromise = openVoiceStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'paraformer-realtime-v2',
      },
      {},
      { createWebSocket: () => socket, abortSignal: controller.signal },
    );
    socket.emit('open');
    socket.emit(
      'message',
      JSON.stringify({ header: { event: 'task-started' } }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        header: { event: 'result-generated' },
        payload: {
          output: { sentence: { text: 'hello world', sentence_end: true } },
        },
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({ header: { event: 'task-finished' } }),
      false,
    );

    await expect(session.finish()).resolves.toBe('hello world');
    expect(removeAbortListener).toHaveBeenCalledWith(
      'abort',
      expect.any(Function),
    );
  });

  // 【補足】バックプレッシャー（backpressure）対策: 送信待ちバッファが 1MiB を超えている間は、
  // 音声チャンクを送らずに捨てる（ネットワークが詰まったときにメモリが際限なく増えるのを防ぐ）。
  // バッファが空けば再び送信される。`socket.sent.length = 0` は開始時に送った run-task メッセージを消している。
  it('drops audio chunks when the socket buffer is backed up', async () => {
    const socket = new FakeSocket();
    const session = await startSession(socket);
    socket.sent.length = 0;

    socket.bufferedAmount = 1024 * 1024 + 1;
    session.pushAudio(new Uint8Array([1, 2, 3]));
    session.pushAudio(new Uint8Array([4, 5, 6]));

    expect(socket.sent).toEqual([]);

    socket.bufferedAmount = 0;
    session.pushAudio(new Uint8Array([7]));
    expect(socket.sent).toEqual([new Uint8Array([7])]);
  });

  // 【補足】サーバーが task-finished を返さない場合、60 秒（FINISH_TIMEOUT_MS）でタイムアウトし、ソケットを閉じる。
  // `void transcriptPromise.catch(...)` は、時間を進めている間に reject が「未処理の Promise 拒否」として
  // 警告されるのを防ぐための空のハンドラ（後の expect で改めて検証する）。
  it('rejects finish when the task never finishes', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const session = await startSession(socket);

    const transcriptPromise = session.finish();
    void transcriptPromise.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(transcriptPromise).rejects.toThrow(
      'Voice stream finish timed out.',
    );
    expect(socket.readyState).toBe(3);
  });

  // 【補足】サーバーの task-failed は、エラーメッセージと接続先 URL を含むエラーとして finish() を失敗させる
  // （どのエンドポイントで失敗したか分かるようにするため）。
  it('rejects finish when the server sends task-failed', async () => {
    const socket = new FakeSocket();
    const session = await startSession(socket);

    const transcriptPromise = session.finish();
    socket.emit(
      'message',
      JSON.stringify({
        header: {
          event: 'task-failed',
          error_code: '429',
          error_message: 'rate limited',
        },
      }),
      false,
    );

    await expect(transcriptPromise).rejects.toThrow('rate limited');
    await expect(transcriptPromise).rejects.toThrow(
      'wss://dashscope.example/api-ws/v1/inference',
    );
  });

  // 【補足】サーバーから来たエラーメッセージは信頼できない入力なので、ANSI エスケープシーケンス（\x1b）を
  // 可視の文字列 '\u001b' に置き換えて端末を操作されないようにし、さらに長さを 200 文字程度に切り詰める。
  it('sanitizes and caps task-failed server messages', async () => {
    const socket = new FakeSocket();
    const session = await startSession(socket);

    const transcriptPromise = session.finish();
    const longMessage = `bad\x1b[8mhidden\x1b[0m ${'x'.repeat(300)}`;
    socket.emit(
      'message',
      JSON.stringify({
        header: {
          event: 'task-failed',
          error_code: '500',
          error_message: longMessage,
        },
      }),
      false,
    );

    await expect(transcriptPromise).rejects.toThrow(
      'bad\\u001b[8mhidden\\u001b[0m',
    );
    await expect(transcriptPromise).rejects.not.toThrow('x'.repeat(220));
  });
});
