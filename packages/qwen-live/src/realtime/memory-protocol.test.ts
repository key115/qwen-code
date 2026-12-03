/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { MemoryDialogueCollector } from '../memory/dialogue.js';
import { MEMORY_TOOLS } from '../memory/tools.js';
import {
  openQwenRealtimeSession,
  MAX_REALTIME_INSTRUCTIONS_CHARS,
  QwenRealtimeError,
  type QwenRealtimeCallbacks,
} from './realtime-session.js';

// 【補足】このファイルの役割: realtime-session.ts（Realtime API の WebSocket クライアント）のうち、
// 記憶（memory）機能と関わる部分のプロトコル挙動をテストする。主な観点は 2 つ:
// 1. 設定の公開（publication）: 記憶検索結果を埋め込んだ新しい指示文（instructions）やツール一覧を configure() で
//    差し替えたとき、session.update をいつ送るか（応答の実行中は送らず、アイドルになってから送る）。
// 2. 会話の境界（dialogue boundaries）: onDialogue コールバックで「ユーザーの 1 発言」「アシスタントの 1 発言」を
//    記憶用に正しく区切って通知できるか（遅れて届く ASR、割り込み、合成音声の除外、切断時のフラッシュなど）。
// onDialogue の通知は ../memory/dialogue.ts の MemoryDialogueCollector が受け取り、会話記録として保存する。
// 実際のネットワークは使わず、下の MemorySocket（偽の WebSocket）にサーバーイベントを直接流し込んで検証する。

// 【補足】テスト用の偽 WebSocket。openQwenRealtimeSession() の第 3 引数 { createWebSocket } で差し込む。
// - send(): クライアントが送った JSON を sent 配列に記録する（後で messages(type) で種類ごとに取り出して検証）。
// - on(): ws ライブラリと同じ形でイベントハンドラーを登録する。
// - message(): 「サーバーからこのイベントが届いた」ことを再現するため、登録済み 'message' ハンドラーを同期的に呼ぶ。
// readyState=1 は WebSocket の OPEN 状態（3 は CLOSED）。bufferedAmount=0 は送信バッファが空であることを表す。
class MemorySocket {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  send(value: string | Uint8Array): void {
    this.sent.push(JSON.parse(String(value)));
  }
  close(): void {
    this.readyState = 3;
  }
  on(name: string, callback: (...args: unknown[]) => void): void {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), callback]);
  }
  message(value: Record<string, unknown>): void {
    for (const callback of this.handlers.get('message') ?? [])
      callback(JSON.stringify(value), false);
  }
  messages(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((item) => item['type'] === type);
  }
}

// 【補足】セッションを開いて「準備完了」状態まで進めるヘルパー。
// openQwenRealtimeSession() は session.updated を受け取るまで Promise を解決しないため、
// session.created（接続確立 → クライアントが初期 session.update を送る）と session.updated（設定反映完了）を
// 順に流し込んでから await する。このため以降のテストでは sent に初期の session.update が 1 件含まれている。
async function connect(callbacks: QwenRealtimeCallbacks = {}) {
  const socket = new MemorySocket();
  const pending = openQwenRealtimeSession(
    {
      endpoint: 'https://example.test',
      apiKey: 'test-key',
      model: 'test',
      callEpoch: 1,
      instructions: 'base instructions',
      tools: MEMORY_TOOLS,
    },
    callbacks,
    { createWebSocket: () => socket },
  );
  socket.message({ type: 'session.created' });
  socket.message({ type: 'session.updated' });
  return { socket, session: await pending };
}

// 【補足】以下はサーバーイベントを短く送るためのヘルパー群。
// - input(): ユーザー発話アイテムの確定（input_audio_buffer.committed）。text を渡すと ASR（音声認識）の確定結果も続けて送る。
// - created()/done(): モデル応答の開始（response.created）と正常終了（response.done, status=completed）。
// - text(): 応答テキストの確定（response.output_text.done）。
// - call(): 応答内のツール呼び出し（function_call アイテム）の完了。既定は記憶検索ツール omniretrieve。
function input(socket: MemorySocket, id = 'input-1', text?: string): void {
  socket.message({ type: 'input_audio_buffer.committed', item_id: id });
  if (text !== undefined)
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: id,
      transcript: text,
    });
}
function created(socket: MemorySocket, id: string): void {
  socket.message({ type: 'response.created', response: { id } });
}
function done(socket: MemorySocket, id: string): void {
  socket.message({
    type: 'response.done',
    response: { id, status: 'completed' },
  });
}
function text(socket: MemorySocket, id: string, value: string): void {
  socket.message({
    type: 'response.output_text.done',
    response_id: id,
    text: value,
  });
}
function call(
  socket: MemorySocket,
  responseId: string,
  callId: string,
  name = 'omniretrieve',
): void {
  socket.message({
    type: 'response.output_item.done',
    response_id: responseId,
    item: {
      id: 'item-' + callId,
      type: 'function_call',
      call_id: callId,
      name,
      arguments: JSON.stringify({ query: 'tea', source: 'dialogue' }),
    },
  });
}

describe('Memory Realtime publication and dialogue boundaries', () => {
  // 【補足】記憶検索ツールの結果で指示文を更新する典型的な流れを検証する。
  // 1. ユーザー発話 → 応答 'direct' の中で omniretrieve が呼ばれる。
  // 2. 応答の実行中に configure() で検索結果入りの指示文に差し替える → この時点では session.update は送られない
  //    （初期分の 1 件のまま）。実行中の応答がどちらの設定で動くか曖昧になるのを避けるため。
  // 3. submitFunctionOutput() でツールの受付票を返しても、まだ送られない。
  // 4. response.done で応答が終わると、session.update が送られ、続き（ツール結果を受けて話す continuation）の
  //    response.create にも最新の指示文が同梱される。これで続きの応答が検索結果を確実に参照できる。
  // input_audio_buffer.commit が 0 件なのは、続きの応答のために音声バッファを勝手に確定していないことの確認。
  it('stages active configuration and puts updated memory on the receipt continuation', async () => {
    const onFunctionCall = vi.fn();
    const { socket, session } = await connect({ onFunctionCall });
    input(socket, 'input-1', 'What did I say about tea?');
    created(socket, 'direct');
    call(socket, 'direct', 'retrieve');
    expect(onFunctionCall).toHaveBeenCalledOnce();
    session.configure({
      instructions: 'base\n<retrieved>green tea</retrieved>',
      tools: MEMORY_TOOLS,
    });
    expect(socket.messages('session.update')).toHaveLength(1);
    session.submitFunctionOutput(
      { callEpoch: 1, callId: 'retrieve' },
      'Successfully searched past conversations. 1 matched.',
    );
    expect(socket.messages('session.update')).toHaveLength(1);
    done(socket, 'direct');
    await Promise.resolve();
    const update = socket.messages('session.update').at(-1)?.['session'];
    expect(update).toMatchObject({
      instructions: 'base\n<retrieved>green tea</retrieved>',
    });
    const response = socket.messages('response.create').at(-1)?.['response'];
    expect(response).toMatchObject({
      instructions: 'base\n<retrieved>green tea</retrieved>',
      modalities: ['text', 'audio'],
    });
    expect(socket.messages('input_audio_buffer.commit')).toHaveLength(0);
    created(socket, 'continuation');
    text(socket, 'continuation', 'You mentioned green tea.');
    done(socket, 'continuation');
    session.close({ discardPendingInput: true });
  });

  // 【補足】記憶機能を無効化してツールを空にした場合の検証。
  // ツールの取り消しは「即時」に効く: 設定変更後に遅れて届いた omnibio（記憶ツール）の呼び出しは
  // onFunctionCall に渡されない（無効化したはずの機能が実行されないための安全策）。
  // 一方でサーバーへの session.update 送信は、応答が終わってアイドルになってからまとめて行う。
  it('revokes removed tools immediately and persists their removal only at idle', async () => {
    const onFunctionCall = vi.fn();
    const { socket, session } = await connect({ onFunctionCall });
    input(socket, 'input-1', 'Remember this.');
    created(socket, 'direct');
    session.configure({ instructions: 'memory disabled', tools: [] });
    call(socket, 'direct', 'late-memory', 'omnibio');
    expect(onFunctionCall).not.toHaveBeenCalled();
    expect(socket.messages('session.update')).toHaveLength(1);
    done(socket, 'direct');
    await Promise.resolve();
    expect(socket.messages('session.update').at(-1)?.['session']).toEqual({
      instructions: 'memory disabled',
      tools: [],
    });
    expect(
      socket.messages('response.create').at(-1)?.['response'],
    ).toMatchObject({ instructions: 'memory disabled' });
    session.close({ discardPendingInput: true });
  });

  // 【補足】onDialogue に何を記録し、何を記録しないかの検証。
  // - ASR（ユーザー発話の文字起こし）が応答より遅れて届いても、ユーザー発言として記録される（同じ確定が 2 回来ても 1 回だけ）。
  // - ツール呼び出し前のつなぎの発話（"I will check."）は source='filler'、ツール結果を受けた続きは 'normal' として記録される。
  // - プロアクティブ通知への応答（respondToProactiveEvent）や、バックエンドからの読み上げ（speakToUser）は
  //   ユーザーとの実際の会話ではない合成発話なので記録しない（呼び出し回数が 3 回のまま）。
  //   これを記録すると、システムが言わせた内容が「ユーザーとの会話の記憶」として残ってしまう。
  it('records late ASR and user-authorized continuations but excludes synthetic speech', async () => {
    const onDialogue = vi.fn();
    const { socket, session } = await connect({ onDialogue });
    input(socket);
    created(socket, 'direct');
    text(socket, 'direct', 'I will check.');
    call(socket, 'direct', 'retrieve');
    done(socket, 'direct');
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'input-1',
      transcript: 'My tea preference?',
    });
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'input-1',
      transcript: 'My tea preference?',
    });
    session.submitFunctionOutput(
      { callEpoch: 1, callId: 'retrieve' },
      '1 matched.',
    );
    created(socket, 'continuation');
    text(socket, 'continuation', 'You like green tea.');
    done(socket, 'continuation');
    expect(
      onDialogue.mock.calls.map(([event]) => [
        event.role,
        event.text,
        event.source,
      ]),
    ).toEqual([
      ['assistant', 'I will check.', 'filler'],
      ['user', 'My tea preference?', undefined],
      ['assistant', 'You like green tea.', 'normal'],
    ]);
    expect(session.respondToProactiveEvent('Movement detected.')).toBe(true);
    created(socket, 'proactive');
    text(socket, 'proactive', 'Movement detected.');
    done(socket, 'proactive');
    expect(session.speakToUser('A background job completed.')).toBe(true);
    created(socket, 'background');
    text(socket, 'background', 'A background job completed.');
    done(socket, 'background');
    expect(onDialogue).toHaveBeenCalledTimes(3);
    session.close({ discardPendingInput: true });
  });

  // 【補足】文字起こしに失敗した発話を「処理済み（retired）」にして、後続の会話記録が止まらないことの検証。
  // MemoryDialogueCollector は発話の順序を守るため、文字起こし待ちの入力があるとその後の記録を保留する。
  // 失敗した入力を退役させないと、通話終了まで後続の発言（'I prefer green tea.' 等）が記録されなくなる。
  // また、退役後に遅れて届いた文字起こしは無視される（記録回数が 1 回のまま）ことも確認する。
  // 文字起こし失敗自体は、他に失われる発話が無いので非致命（fatal: false）のエラーとして通知される。
  it('retires a failed late ASR input so subsequent dialogue records before call end', async () => {
    const recordUser = vi.fn();
    const recordAssistant = vi.fn();
    const collector = new MemoryDialogueCollector({
      recordUser,
      recordAssistant,
    });
    const onError = vi.fn();
    const { socket, session } = await connect({
      onInputCommitted: (event) => collector.beginInput(event.itemId!),
      onDialogue: (event) => collector.accept(event),
      onError,
    });
    try {
      input(socket, 'failed-input');
      created(socket, 'first');
      text(socket, 'first', 'An answer without a reliable transcript.');
      done(socket, 'first');
      socket.message({
        type: 'conversation.item.input_audio_transcription.failed',
        item_id: 'failed-input',
        error: { message: 'Transcription unavailable' },
      });
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ fatal: false }),
      );
      input(socket, 'second-input', 'I prefer green tea.');
      created(socket, 'second');
      text(socket, 'second', 'You prefer green tea.');
      done(socket, 'second');
      expect(recordUser.mock.calls).toEqual([['I prefer green tea.']]);
      expect(recordAssistant.mock.calls).toEqual([
        ['You prefer green tea.', { source: 'normal', interrupted: false }],
      ]);
      socket.message({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'failed-input',
        transcript: 'A late transcript for the already retired input.',
      });
      expect(recordUser).toHaveBeenCalledOnce();
      expect(recordAssistant).toHaveBeenCalledOnce();
    } finally {
      session.close({ discardPendingInput: true });
      collector.close();
    }
  });

  // 【補足】応答が始まる前に文字起こしが失敗した場合、その発話は失われる（fatal: true のエラー）。
  // その際、エラー通知より先に「空テキストのユーザー発言」として onDialogue で退役を通知することを、
  // イベント順 ['retired', 'error'] で確認する。順序が逆だと、記録側が待ち状態のまま通話が終わってしまう。
  it('retires a committed failed ASR input before reporting input loss', async () => {
    const events: string[] = [];
    const { socket, session } = await connect({
      onDialogue: (event) => {
        expect(event).toMatchObject({
          inputItemId: 'failed-input',
          role: 'user',
          text: '',
        });
        events.push('retired');
      },
      onError: (error) => {
        expect(error.fatal).toBe(true);
        events.push('error');
      },
    });
    input(socket, 'failed-input');
    socket.message({
      type: 'conversation.item.input_audio_transcription.failed',
      item_id: 'failed-input',
      error: { message: 'Transcription unavailable' },
    });
    expect(events).toEqual(['retired', 'error']);
    session.close({ discardPendingInput: true });
  });

  // 【補足】item_id が無い、または未登録（まだ committed されていない）の ID に対する文字起こし失敗では、
  // 何も退役させないことを確認する。誤って退役させると、その後に同じ ID で届く本物の発話が記録されなくなる。
  // it.each は配列の各値でテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s にその値が入る。
  it.each([undefined, 'future-input'])(
    'does not retire dialogue for an ASR failure with an unregistered id %s',
    async (itemId) => {
      const onDialogue = vi.fn();
      const { socket, session } = await connect({ onDialogue });
      socket.message({
        type: 'conversation.item.input_audio_transcription.failed',
        ...(itemId ? { item_id: itemId } : {}),
        error: { message: 'Transcription unavailable' },
      });
      expect(onDialogue).not.toHaveBeenCalled();
      input(socket, 'future-input', 'A real subsequent question.');
      expect(onDialogue).toHaveBeenCalledWith(
        expect.objectContaining({
          inputItemId: 'future-input',
          role: 'user',
          text: 'A real subsequent question.',
        }),
      );
      session.close({ discardPendingInput: true });
    },
  );

  // 【補足】応答途中で cancelResponse()（クライアント側からの取り消し）をした場合も、
  // それまでに出力されたテキストを interrupted: true 付きで記録することの検証（途中までの発言も会話の一部として残す）。
  it('preserves interrupted user-response text with an interruption marker', async () => {
    const onDialogue = vi.fn();
    const { socket, session } = await connect({ onDialogue });
    input(socket, 'input-1', 'Tell me more.');
    created(socket, 'direct');
    text(socket, 'direct', 'The answer begins');
    session.cancelResponse();
    expect(onDialogue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        role: 'assistant',
        text: 'The answer begins',
        source: 'normal',
        interrupted: true,
      }),
    );
    session.close({ discardPendingInput: true });
  });

  // 【補足】ユーザーが応答の途中で話し始めた（speech_started）場合、サーバーからのキャンセル確認
  // （status=cancelled の response.done）を待たずに、途中までの回答を「割り込まれた発言」として先に記録する。
  // 記録順が「1 つ目の質問 → 途中の回答 → 2 つ目の質問」と時系列どおりになることが重要。
  it('reports an interrupted answer before the next user transcript, without waiting for cancel ACK', async () => {
    const onDialogue = vi.fn();
    const { socket, session } = await connect({ onDialogue });
    input(socket, 'input-1', 'First question');
    created(socket, 'direct');
    text(socket, 'direct', 'A partial answer');
    socket.message({
      type: 'input_audio_buffer.speech_started',
      item_id: 'input-2',
    });
    input(socket, 'input-2', 'Second question');
    socket.message({
      type: 'response.done',
      response: { id: 'direct', status: 'cancelled' },
    });
    expect(
      onDialogue.mock.calls.map(([event]) => [
        event.role,
        event.text,
        event.interrupted,
      ]),
    ).toEqual([
      ['user', 'First question', undefined],
      ['assistant', 'A partial answer', true],
      ['user', 'Second question', undefined],
    ]);
    session.close({ discardPendingInput: true });
  });

  // 【補足】初期の指示文が上限 MAX_REALTIME_INSTRUCTIONS_CHARS を超えていたら、WebSocket を作る前に
  // 設定エラー（configuration, fatal）で失敗することの検証。無駄な接続や API への不正リクエストを防ぐ。
  it('rejects oversized initial instructions before opening a socket', async () => {
    const createWebSocket = vi.fn(() => new MemorySocket());
    await expect(
      openQwenRealtimeSession(
        {
          endpoint: 'https://example.test',
          model: 'test',
          callEpoch: 1,
          instructions: 'x'.repeat(MAX_REALTIME_INSTRUCTIONS_CHARS + 1),
          tools: MEMORY_TOOLS,
        },
        {},
        { createWebSocket },
      ),
    ).rejects.toMatchObject({
      constructor: QwenRealtimeError,
      code: 'instructions_too_large',
      kind: 'configuration',
      fatal: true,
    });
    expect(createWebSocket).not.toHaveBeenCalled();
  });

  // 【補足】プロバイダー（Realtime API）が 1 つの回答を複数の response（part-1, part-2）に分けて返した場合でも、
  // 同じユーザー入力への 1 回答として改行で連結して記録することの検証（記録が途中で切れないように）。
  it('retains all parts of a provider-split answer as one recorded response', async () => {
    const onDialogue = vi.fn();
    const { socket, session } = await connect({ onDialogue });
    input(socket, 'input-1', 'Tell me both points.');
    created(socket, 'part-1');
    text(socket, 'part-1', 'First point is blue.');
    created(socket, 'part-2');
    text(socket, 'part-2', 'Second point is red.');
    done(socket, 'part-2');
    expect(onDialogue).toHaveBeenCalledTimes(2);
    expect(onDialogue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        inputItemId: 'input-1',
        role: 'assistant',
        text: 'First point is blue.\nSecond point is red.',
        source: 'normal',
        interrupted: false,
      }),
    );
    session.close({ discardPendingInput: true });
  });

  // 【補足】アイドル時の configure() は即座に session.update を送るが、同じ内容を 2 回渡しても重複送信しない
  // （初期分 1 件 + 変更 1 件 = 2 件）。上限超えの指示文は RangeError を投げ、状態を変えず何も送らないことも確認する。
  it('deduplicates idle publication and rejects oversized updates before changing state', async () => {
    const { socket, session } = await connect();
    session.configure({ instructions: 'new memory', tools: MEMORY_TOOLS });
    session.configure({ instructions: 'new memory', tools: MEMORY_TOOLS });
    expect(socket.messages('session.update')).toHaveLength(2);
    expect(() =>
      session.configure({ instructions: 'x'.repeat(100001), tools: [] }),
    ).toThrow(RangeError);
    expect(socket.messages('session.update')).toHaveLength(2);
    session.close();
  });

  // 【補足】通話が終わる 3 つの経路（remote: ネットワーク切断 1006 / provider: サーバーの error イベント /
  // client: こちらから flushDialogue() + close()）のいずれでも、それまでに生成済みの会話を onDialogue で
  // 吐き出してから onClose を呼ぶことの検証。順序が逆だと、通話終了処理の時点で最後の発言が記憶に残らない。
  // 応答は response.done 前に終わっているため、アシスタント発言は interrupted: true として記録される。
  // `as const` は配列要素をリテラル型（'remote' | 'provider' | 'client'）として扱わせる TypeScript の指定。
  it.each(['remote', 'provider', 'client'] as const)(
    'flushes already-produced user dialogue on %s closure before notifying consumers',
    async (reason) => {
      const onDialogue = vi.fn();
      const order: string[] = [];
      const { socket, session } = await connect({
        onDialogue: (event) => {
          onDialogue(event);
          order.push(event.role);
        },
        onClose: () => order.push('close'),
      });
      input(socket, 'input-1', 'When is my appointment?');
      created(socket, 'direct');
      socket.message({
        type: 'response.audio_transcript.done',
        response_id: 'direct',
        transcript: 'Your appointment is on Tuesday.',
      });
      if (reason === 'remote')
        for (const cb of socket.handlers.get('close') ?? [])
          cb(1006, 'network lost');
      else if (reason === 'provider')
        socket.message({
          type: 'error',
          error: { message: 'connection failed' },
        });
      else {
        session.flushDialogue();
        session.close({ discardPendingInput: true });
      }
      expect(onDialogue).toHaveBeenLastCalledWith(
        expect.objectContaining({
          role: 'assistant',
          text: 'Your appointment is on Tuesday.',
          interrupted: true,
        }),
      );
      expect(order).toEqual(['user', 'assistant', 'close']);
    },
  );
});
