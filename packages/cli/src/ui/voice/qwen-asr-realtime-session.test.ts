/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveQwenRealtimeUrl,
  openQwenAsrRealtimeStream,
} from './qwen-asr-realtime-session.js';

// 【補足】このファイルの役割: qwen-asr-realtime-session.ts のテスト。openQwenAsrRealtimeStream() は
// qwen3-asr-flash-realtime モデルへ WebSocket で接続し、OpenAI Realtime API に似たイベント形式で
// 音声をストリーミング認識する。プロトコルの流れ（サーバー ⇄ クライアント）:
// 1. サーバー 'session.created' → クライアント 'session.update'（PCM 16kHz、言語、キーターム corpus_text を設定）
// 2. サーバー 'session.updated' → セッション確立（Promise が解決）
// 3. pushAudio() → 'input_audio_buffer.append'（PCM を base64 文字列にして送る）
// 4. 途中結果 '...transcription.text' → onInterim コールバック
// 5. finish() → 'input_audio_buffer.commit' と 'session.finish' を送り、
//    '...transcription.completed'（最終テキスト）と 'session.finished' を待つ
// 実際の WebSocket の代わりに FakeSocket を注入し、サーバーからのメッセージを emit で再現する。
// voice-stream-session.test.ts（DashScope タスク型）と同様の観点（中断・バックプレッシャー・タイムアウト・異常切断・
// エラーメッセージの無害化）をこちらのプロトコルでも検証している。

// 【補足】ws ライブラリの WebSocket を模した偽オブジェクト。sent に送信内容を記録し、emit でイベントを発火する。
// readyState 3 = CLOSED。bufferedAmount = 未送信バイト数（バックプレッシャー検証用）。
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

// 【補足】index 番目に送信された JSON メッセージをオブジェクトに戻すヘルパー。
function parseSent(socket: FakeSocket, index: number): Record<string, unknown> {
  return JSON.parse(String(socket.sent[index]));
}

describe('qwen-asr-realtime-session', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】OpenAI 互換の baseUrl から WebSocket の URL（/api-ws/v1/realtime?model=...）を導出する。
  // https → wss、http → ws、プロキシ用のパス接頭辞（/dashscope）は保持する。
  it('derives the Qwen realtime endpoint from the provider host', () => {
    expect(
      deriveQwenRealtimeUrl(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'qwen3-asr-flash-realtime',
      ),
    ).toBe(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(
      deriveQwenRealtimeUrl(
        'http://localhost:8080/dashscope/v1',
        'qwen3-asr-flash-realtime',
      ),
    ).toBe(
      'ws://localhost:8080/dashscope/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
  });

  // 【補足】中断シグナル（AbortSignal）で、接続確立中・確立後のどちらでもソケットを閉じ、Promise を reject することを確認する。
  it('aborts an upstream connection while it is opening', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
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
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      {
        createWebSocket: () => socket,
        abortSignal: controller.signal,
      },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    controller.abort();

    expect(socket.readyState).toBe(3);
    await expect(session.finish()).rejects.toThrow(
      'Voice stream opening was aborted.',
    );
  });

  // 【補足】正常系の一連の流れを検証する中心的なテスト（上記の手順 1〜5）。
  // - 接続時に API キーを Authorization: Bearer ヘッダーで渡す
  // - session.update で言語 'zh' とキーターム（corpus_text）を送る。turn_detection: null はサーバー側の
  //   自動発話区切り（VAD）を無効にし、クライアントが commit したタイミングで確定させる設定
  // - [1,2,3] の PCM は base64 で 'AQID' になる
  // - 途中結果は text + stash（未確定部分）を連結して onInterim に渡す
  // - 完了時に abort リスナーを外す（リーク防止）
  it('streams PCM chunks as base64 events and resolves the completed transcript', async () => {
    const socket = new FakeSocket();
    const createWebSocket = vi.fn(() => socket);
    const controller = new AbortController();
    const removeAbortListener = vi.spyOn(
      controller.signal,
      'removeEventListener',
    );
    const interim = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        apiKey: 'sk-test',
        model: 'qwen3-asr-flash-realtime',
        language: 'zh',
        keytermsContext: 'grep regex OAuth',
      },
      { onInterim: interim },
      { createWebSocket, abortSignal: controller.signal },
    );

    expect(createWebSocket).toHaveBeenCalledWith(
      'wss://dashscope.example/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
      { headers: { Authorization: 'Bearer sk-test' } },
    );

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.created', event_id: 'created' }),
      false,
    );
    expect(parseSent(socket, 0)).toMatchObject({
      type: 'session.update',
      session: {
        input_audio_format: 'pcm',
        sample_rate: 16000,
        input_audio_transcription: {
          language: 'zh',
          corpus_text: 'grep regex OAuth',
        },
        turn_detection: null,
      },
    });

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    session.pushAudio(new Uint8Array([1, 2, 3]));
    expect(parseSent(socket, 1)).toMatchObject({
      type: 'input_audio_buffer.append',
      audio: 'AQID',
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.text',
        text: 'hello',
        stash: ' world',
      }),
      false,
    );
    expect(interim).toHaveBeenCalledWith('hello world');

    const transcriptPromise = session.finish();
    expect(parseSent(socket, 2)).toMatchObject({
      type: 'input_audio_buffer.commit',
    });
    expect(parseSent(socket, 3)).toMatchObject({
      type: 'session.finish',
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'hello world',
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(transcriptPromise).resolves.toBe('hello world');
    expect(removeAbortListener).toHaveBeenCalledWith(
      'abort',
      expect.any(Function),
    );
  });

  // 【補足】バックプレッシャー対策: 送信待ちバッファが 1MiB を超えている間は音声チャンクを捨て、
  // バッファが空いたら送信を再開する（ネットワークが詰まったときのメモリ増大を防ぐ）。
  it('drops realtime audio chunks when the socket buffer is backed up', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.bufferedAmount = 1024 * 1024 + 1;
    session.pushAudio(new Uint8Array([1, 2, 3]));

    expect(socket.sent).toEqual([]);
  });

  it('resumes sending after realtime socket backpressure clears', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.bufferedAmount = 1024 * 1024 + 1;
    session.pushAudio(new Uint8Array([1, 2, 3]));
    socket.bufferedAmount = 0;
    session.pushAudio(new Uint8Array([4, 5, 6]));

    expect(socket.sent).toHaveLength(1);
    expect(parseSent(socket, 0)).toMatchObject({
      type: 'input_audio_buffer.append',
      audio: 'BAUG',
    });
  });

  // 【補足】準備完了（session.updated）前に session.finished が来るのは異常なので、接続を失敗扱いにしてソケットを閉じる。
  it('rejects when the server finishes before the session is ready', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );

    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(sessionPromise).rejects.toThrow(
      'Qwen ASR realtime session finished before it was ready.',
    );
    expect(socket.readyState).toBe(3);
  });

  // 【補足】session.finished が来なければ 60 秒でタイムアウトする。`void ...catch()` は時間を進めている間の
  // 「未処理の Promise 拒否」警告を防ぐための空ハンドラ。
  it('rejects finish when the server never sends session.finished', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    const transcriptPromise = session.finish();
    void transcriptPromise.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(transcriptPromise).rejects.toThrow(
      'Qwen ASR realtime finish timed out.',
    );
    expect(socket.readyState).toBe(3);
  });

  // 【補足】finish() より先にサーバーがセッションを終えていても、受け取った最終テキストを返せることを確認する。
  it('resolves finish when the server already finished the session', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'server finished first',
      }),
      false,
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.finished', event_id: 'finished' }),
      false,
    );

    await expect(session.finish()).resolves.toBe('server finished first');
  });

  // 【補足】録音中に届いた認識失敗イベントは保持され、後の finish() でそのエラーとして reject される。
  // さらに onError が登録されていれば即座に通知し、ソケットを閉じる（次のテスト）。
  it('preserves transcription failures that arrive before finish', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'server failed' },
      }),
      false,
    );

    await expect(session.finish()).rejects.toThrow('server failed');
  });

  it('notifies transcription failures that arrive while recording', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      { onError },
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.failed',
        error: { message: 'server failed while recording' },
      }),
      false,
    );

    expect(onError).toHaveBeenCalledWith(
      new Error('server failed while recording'),
    );
    expect(socket.readyState).toBe(3);
    await expect(session.finish()).rejects.toThrow(
      'server failed while recording',
    );
  });

  // 【補足】予期しない切断は onError で即通知し（「文字起こしが不完全かもしれない」）、finish() も失敗させる。
  // 確定済みテキストがあっても session.finished 前の切断なら正常結果としては返さない（次のテスト）。
  it('notifies and rejects finish when the realtime socket closed before finish', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      { onError },
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit('close');

    expect(onError).toHaveBeenCalledWith(
      new Error(
        'Qwen ASR realtime connection closed unexpectedly. Transcript may be incomplete.',
      ),
    );
    await expect(session.finish()).rejects.toThrow(
      'Qwen ASR realtime connection closed unexpectedly.',
    );
  });

  it('rejects committed transcript when the socket closes before session.finished', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    socket.emit(
      'message',
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'hello world',
      }),
      false,
    );

    const transcriptPromise = session.finish();
    socket.emit('close');

    await expect(transcriptPromise).rejects.toThrow(
      'Qwen ASR realtime connection closed unexpectedly.',
    );
  });

  // 【補足】サーバーのエラーメッセージは信頼できない入力なので、ANSI エスケープ（\x1b）を可視の '\u001b' に
  // 置き換えて端末操作を防ぎ、長さも約 200 文字に切り詰める。
  it('sanitizes and caps realtime server error messages', async () => {
    const socket = new FakeSocket();
    const sessionPromise = openQwenAsrRealtimeStream(
      {
        baseUrl: 'https://dashscope.example/v1',
        model: 'qwen3-asr-flash-realtime',
      },
      {},
      { createWebSocket: () => socket },
    );
    socket.emit(
      'message',
      JSON.stringify({ type: 'session.updated', event_id: 'updated' }),
      false,
    );
    const session = await sessionPromise;

    const transcriptPromise = session.finish();
    const longMessage = `bad\x1b[8mhidden\x1b[0m ${'x'.repeat(300)}`;
    socket.emit(
      'message',
      JSON.stringify({
        type: 'error',
        error: { message: longMessage },
      }),
      false,
    );

    await expect(transcriptPromise).rejects.toThrow(
      'bad\\u001b[8mhidden\\u001b[0m',
    );
    await expect(transcriptPromise).rejects.not.toThrow('x'.repeat(220));
  });
});
