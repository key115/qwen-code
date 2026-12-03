/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { PROACTIVE_SESSION_TOOLS } from '../tools/definitions.js';
import {
  deriveQwenOmniRealtimeUrl,
  openQwenRealtimeSession,
  QWEN_REALTIME_LIMITS,
  REMAIN_SILENT_TOOL_NAME,
  type QwenRealtimeCallbacks,
  type QwenRealtimeDeps,
  type QwenRealtimeSession,
  type RealtimeToolDefinition,
} from './realtime-session.js';

// 【補足】このファイルの役割: realtime-session.ts（DashScope qwen-omni Realtime API の WebSocket クライアント）の総合テスト。
// 実際のネットワークは使わず、FakeSocket（偽の WebSocket）にサーバーイベントを流し込み、
// クライアントが送ったメッセージ（sent）とコールバック呼び出しを検証する。主な検証観点:
// 1. 接続・初期設定（session.update の内容、音声フォーマット、URL 生成、資格情報の扱い）
// 2. 応答の調停（direct / tool_continuation / backend_speech / proactive / proactive_repair などの authority ごとの扱い、
//    ユーザーの割り込み、プロバイダーによる応答分割、キュー、タイムアウト）
// 3. ツール呼び出しの権限（どの応答からどのツールを実行してよいか）と受付票（submitFunctionOutput）の扱い
// 4. 文字起こし（ASR）と発話アイテムの対応付け、handoff 用の会話履歴の取り出し
// 5. デバッグ通知（onProtocolDebug）が個人情報や秘密を漏らさないこと
// 実装を変更すると挙動が崩れやすい箇所なので、各 it が「1 つのプロトコル上の約束事」を固定している。
//
// 【補足】以下はテストで使うツール定義。RealtimeToolDefinition のうち次の 2 つはローカル専用フラグ（API には送らない）:
// - capturesTranscript: 呼ばれたときにここまでの会話の文字起こしを取り出して渡す（handoff 用）。
//   その応答は「委譲済み」となり、直接応答の会話記録（direct transcript）からは外れる。
// - continuesResponse: 受付票を返した後にモデルへ「続きを話して」と頼む（tool_continuation 応答を作る）。
const HANDOFF_TOOL: RealtimeToolDefinition = {
  type: 'function',
  function: {
    name: 'handoff',
    description: 'Delegate the current request to the backend agent.',
    parameters: {
      type: 'object',
      properties: { task: { type: 'string' } },
      required: ['task'],
      additionalProperties: false,
    },
  },
  capturesTranscript: true,
};

const LIST_TOOL: RealtimeToolDefinition = {
  type: 'function',
  continuesResponse: true,
  function: {
    name: 'session_list',
    description: 'List the active backend sessions.',
    parameters: { type: 'object', properties: {} },
  },
};

const APPSHOT_TOOL: RealtimeToolDefinition = {
  type: 'function',
  continuesResponse: true,
  function: {
    name: 'appshot',
    description: 'Capture the selected visual source.',
    parameters: { type: 'object', properties: {} },
  },
};

const CREATE_PROACTIVE_MONITOR_TOOL: RealtimeToolDefinition = {
  type: 'function',
  continuesResponse: true,
  function: {
    name: 'create_proactive_monitor',
    description: 'Create a condition-based Proactive monitor.',
    parameters: { type: 'object', properties: {} },
  },
};

const REMAIN_SILENT_DEF: RealtimeToolDefinition = {
  type: 'function',
  function: {
    name: REMAIN_SILENT_TOOL_NAME,
    description: 'Stay silent for this turn.',
    parameters: { type: 'object', properties: {} },
  },
};

// 【補足】テスト用の偽 WebSocket。openQwenRealtimeSession() の deps.createWebSocket で差し込む。
// send() は送信データを sent に記録するだけ、message() は「サーバーからこの JSON が届いた」ことを
// 'message' ハンドラーの同期呼び出しで再現する。emit() で 'close' や 'error' など任意のイベントも起こせる。
// readyState の 1 は OPEN、3 は CLOSED（ブラウザ/ws の WebSocket と同じ値）。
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
    for (const handler of this.handlers.get(event) ?? []) handler(...args);
  }

  message(body: Record<string, unknown>): void {
    this.emit('message', JSON.stringify(body), false);
  }
}

// 【補足】sent の index 番目を JSON として読む / 送信メッセージの type 一覧を得る、検証用の小さなヘルパー。
function sentJson(socket: FakeSocket, index: number): Record<string, unknown> {
  return JSON.parse(String(socket.sent[index]));
}

function sentTypes(socket: FakeSocket): string[] {
  return socket.sent.map((entry) => String(sentJsonEntry(entry)['type']));
}

function sentJsonEntry(entry: string | Uint8Array): Record<string, unknown> {
  return JSON.parse(String(entry));
}

// 【補足】ユーザーの 1 発話を「確定（committed）→ 文字起こし完了」まで一気に進めるヘルパー。
// 実際のサーバーでは VAD（発話区間検出）→ committed → ASR 完了の順に届くので、その後半を再現している。
function commitFinalInput(
  socket: FakeSocket,
  itemId: string,
  transcript: string,
): void {
  socket.message({
    type: 'input_audio_buffer.committed',
    event_id: itemId + '-committed',
    item_id: itemId,
  });
  socket.message({
    type: 'conversation.item.input_audio_transcription.completed',
    event_id: itemId + '-transcript',
    item_id: itemId,
    transcript,
  });
}

// 【補足】音声入力を含むユーザーメッセージが会話に追加された（conversation.item.created）ことを再現する。
// committed の代わりにこのイベントで発話が確定する経路をテストするために使う。
function conversationInputCreated(socket: FakeSocket, itemId: string): void {
  socket.message({
    type: 'conversation.item.created',
    event_id: itemId + '-created',
    item: {
      id: itemId,
      type: 'message',
      role: 'user',
      content: [{ type: 'input_audio' }],
    },
  });
}

// 【補足】以下はサーバーイベントの送信ヘルパー: 設定反映完了 / 応答開始 / 応答終了（status 指定可）/
// ツール呼び出しアイテムの完了（function_call）。
function sessionUpdated(socket: FakeSocket, eventId: string): void {
  socket.message({
    type: 'session.updated',
    event_id: eventId,
    session: { id: 'session-1' },
  });
}

function responseCreated(socket: FakeSocket, responseId: string): void {
  socket.message({
    type: 'response.created',
    event_id: responseId + '-created',
    response: { id: responseId, status: 'in_progress' },
  });
}

function responseDone(
  socket: FakeSocket,
  responseId: string,
  status = 'completed',
): void {
  socket.message({
    type: 'response.done',
    event_id: responseId + '-done',
    response: { id: responseId, status },
  });
}

function functionCall(
  socket: FakeSocket,
  responseId: string,
  callId: string,
  name: string,
  argumentsText: string,
): void {
  socket.message({
    type: 'response.output_item.done',
    event_id: callId + '-done',
    response_id: responseId,
    item: {
      id: 'item-' + callId,
      type: 'function_call',
      name,
      call_id: callId,
      arguments: argumentsText,
    },
  });
}

// 【補足】標準設定でセッションを開き、session.created → session.updated を流して準備完了まで進めるヘルパー。
// callEpoch は 7 固定なので、submitFunctionOutput の参照も { callEpoch: 7, ... } を使う。
// session.created を受けたクライアントは初期 session.update を送るため、sent[0] は常にその初期設定になる。
async function connect(
  socket: FakeSocket,
  callbacks: QwenRealtimeCallbacks = {},
  deps: Omit<QwenRealtimeDeps, 'createWebSocket'> = {},
  tools: readonly RealtimeToolDefinition[] = [
    HANDOFF_TOOL,
    LIST_TOOL,
    APPSHOT_TOOL,
    CREATE_PROACTIVE_MONITOR_TOOL,
    REMAIN_SILENT_DEF,
  ],
): Promise<QwenRealtimeSession> {
  const opening = openQwenRealtimeSession(
    {
      endpoint: 'https://dashscope.example/compatible-mode/v1',
      apiKey: 'sk-test',
      model: 'qwen3.5-omni-plus-realtime',
      callEpoch: 7,
      voice: 'Tina',
      instructions: 'test instructions',
      tools,
    },
    callbacks,
    { ...deps, createWebSocket: () => socket },
  );
  socket.message({ type: 'session.created', event_id: 'session-created' });
  sessionUpdated(socket, 'session-updated');
  return opening;
}

describe('realtime-session', () => {
  // 【補足】ツール（handoff）が呼ばれた応答がその後 status=failed で終わった場合の検証。
  // - 応答失敗は非致命エラー（response_failed, fatal: false）として通知される。
  // - 失敗した応答のツール呼び出しは破棄されるので、後から受付票を返しても false（stale_call として無視）。
  // - それでも通話（WebSocket）は閉じず、sendBackendContext などの操作は引き続き使える。
  // 1 つの応答の失敗で通話全体が切れてしまうと、ユーザー体験が大きく損なわれるため。
  it('R1-9 rejects a dispatched result after nonfatal response failure while keeping transport usable', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onError: vi.fn(),
      onIgnoredEvent: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);
    let closed = false;
    void session.closed.then(() => {
      closed = true;
    });
    try {
      commitFinalInput(socket, 'input-slow-tool', 'Run the delegated task');
      responseCreated(socket, 'response-slow-tool');
      functionCall(
        socket,
        'response-slow-tool',
        'call-slow-tool',
        'handoff',
        JSON.stringify({ task: 'Run the delegated task' }),
      );
      expect(callbacks.onFunctionCall).toHaveBeenCalledOnce();
      responseDone(socket, 'response-slow-tool', 'failed');
      expect(callbacks.onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'response_failed', fatal: false }),
      );
      expect(
        session.submitFunctionOutput(
          { callEpoch: 7, callId: 'call-slow-tool' },
          JSON.stringify({ status: 'accepted', job: 'job_1' }),
        ),
      ).toBe(false);
      expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'stale_call' }),
      );
      await Promise.resolve();
      expect(closed).toBe(false);
      expect(socket.readyState).toBe(socket.OPEN);
      expect(session.sendBackendContext('The backend is still running')).toBe(
        true,
      );
    } finally {
      session.close({ discardPendingInput: true });
    }
  });

  it.each([
    'qwen3.5-omni-plus-realtime',
    'qwen3.5-omni-flash-realtime',
    'qwen3-omni-flash-realtime',
    'custom-realtime',
  ])(
    // 【補足】モデルごとの音声フォーマット指定の検証（it.each でモデル名ごとに繰り返す）。
    // - qwen3.5 系（ドキュメントで新形式が確認されているモデル）: session.audio に入力 16kHz / 出力 24kHz の PCM を明示する。
    // - それ以外（旧モデル・カスタム）: 旧形式の input_audio_format / output_audio_format: 'pcm' だけを送る。
    // どのモデルでも VAD 設定（semantic_vad、自動応答なし、割り込みあり）は同じ。
    // また configure() による 2 回目以降の session.update には音声設定を含めない（初期設定でのみ送る）。
    'pins documented %s PCM output to 24 kHz without changing VAD or legacy models',
    async (model) => {
      const socket = new FakeSocket();
      const opening = openQwenRealtimeSession(
        {
          endpoint: 'https://dashscope.example/compatible-mode/v1',
          apiKey: 'sk-test',
          model,
          callEpoch: 7,
          instructions: 'test instructions',
          tools: [APPSHOT_TOOL],
        },
        {},
        { createWebSocket: () => socket },
      );
      socket.message({ type: 'session.created', event_id: 'created' });
      sessionUpdated(socket, 'ready');
      const session = await opening;
      try {
        const settings = sentJson(socket, 0)['session'] as Record<
          string,
          unknown
        >;
        if (
          model === 'qwen3.5-omni-plus-realtime' ||
          model === 'qwen3.5-omni-flash-realtime'
        ) {
          expect(settings['audio']).toEqual({
            input: {
              format: {
                type: 'pcm',
                sample_rate: 16_000,
              },
            },
            output: {
              format: {
                type: 'pcm',
                sample_rate: 24_000,
              },
            },
          });
          expect(settings).not.toHaveProperty('output_audio_format');
        } else {
          expect(settings).not.toHaveProperty('audio');
          expect(settings).toMatchObject({
            input_audio_format: 'pcm',
            output_audio_format: 'pcm',
          });
        }
        expect(settings['turn_detection']).toEqual({
          type: 'semantic_vad',
          create_response: false,
          interrupt_response: true,
        });
        expect(settings).not.toHaveProperty('sample_rate');
        session.configure({
          instructions: 'updated instructions',
          tools: [APPSHOT_TOOL],
        });
        const updated = sentJson(socket, 1)['session'] as Record<
          string,
          unknown
        >;
        expect(updated).not.toHaveProperty('audio');
        expect(updated).not.toHaveProperty('output_audio_format');
      } finally {
        session.close({ discardPendingInput: true });
      }
    },
  );

  // 【補足】onProtocolDebug（デバッグ用観測コールバック）の検証。受信イベントごとに 1 回、届いた順に通知され、
  // 内容は「そのイベントを処理する前（pre-transition）」の内部状態（保留中の発話数、確定済み入力の有無など）であること。
  // 文字起こし本文（'private words'）のような中身は含めず、ID や状態フラグだけを渡す。
  // プロトコルの不具合調査で「どの状態のときに何が届いたか」を追えるようにするための仕組み。
  it('reports safe pre-transition protocol metadata in provider event order', async () => {
    const socket = new FakeSocket();
    const events: Array<Record<string, unknown>> = [];
    const onError = vi.fn();
    const session = await connect(socket, {
      onProtocolDebug: (event) => events.push(event),
      onError,
    });
    expect(events).toEqual([]);
    session.pushAudio(new Uint8Array([1, 0]));
    expect(session.respondToProactiveEvent('private monitor event')).toBe(true);
    responseCreated(socket, 'response-proactive-debug');
    socket.message({
      type: 'response.done',
      event_id: 'cancel-before-vad',
      response: {
        id: 'response-proactive-debug',
        status: 'cancelled',
        status_details: { type: 'cancelled', reason: 'turn_detected' },
      },
    });
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'vad-start-debug',
      item_id: 'input-debug',
      audio_start_ms: 12,
    });
    socket.message({
      type: 'input_audio_buffer.speech_stopped',
      event_id: 'vad-stop-debug',
      item_id: 'input-debug',
      audio_end_ms: 32,
    });
    socket.message({
      type: 'conversation.item.created',
      event_id: 'created-debug',
      item: {
        id: 'input-debug',
        type: 'message',
        role: 'user',
        content: [{ type: 'input_audio', transcript: 'private words' }],
      },
    });
    socket.message({
      type: 'input_audio_buffer.committed',
      event_id: 'committed-debug',
      item_id: 'input-debug',
    });
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'asr-debug',
      item_id: 'input-debug',
      transcript: 'private words',
    });
    responseCreated(socket, 'response-direct-debug');
    responseDone(socket, 'response-direct-debug');
    expect(events.map((event) => event['eventId'])).toEqual([
      'response-proactive-debug-created',
      'cancel-before-vad',
      'vad-start-debug',
      'vad-stop-debug',
      'created-debug',
      'committed-debug',
      'asr-debug',
      'response-direct-debug-created',
      'response-direct-debug-done',
    ]);
    expect(events[0]).toMatchObject({
      hasPendingResponseCreate: true,
      hasSentInputAudio: true,
    });
    expect(events[1]).toMatchObject({
      responseStatus: 'cancelled',
      statusType: 'cancelled',
      statusReason: 'turn_detected',
      activeResponseAuthority: 'proactive',
      responseCancelled: false,
      speechInputInProgress: false,
    });
    expect(events[2]).toMatchObject({
      pendingSpeechItems: 0,
      speechInputInProgress: false,
      speechCommitPending: false,
    });
    expect(events[3]).toMatchObject({
      pendingSpeechItems: 1,
      hasPendingSpeechItem: true,
      speechInputInProgress: true,
      speechCommitPending: true,
    });
    expect(events[4]).toMatchObject({
      itemType: 'message',
      role: 'user',
      contentKinds: ['input_audio'],
      pendingSpeechItems: 1,
      committedInputItems: 0,
      hasCommittedInputItem: false,
      speechInputInProgress: false,
    });
    expect(events[5]).toMatchObject({
      pendingSpeechItems: 0,
      committedInputItems: 1,
      hasCommittedInputItem: true,
      speechCommitPending: false,
    });
    expect(events[6]).toMatchObject({
      itemId: 'input-debug',
      committedInputItems: 1,
      completedInputTranscripts: 0,
      hasCommittedInputItem: true,
      hasCompletedInputTranscript: false,
    });
    expect(onError).not.toHaveBeenCalled();
    session.close({ discardPendingInput: true });
  });

  // 【補足】ユーザーの割り込みで応答がキャンセルされた場合、デバッグ情報にこちら側で判断したキャンセル理由
  // （cancellationReason: 'user_interrupted'）が載ることを確認する。
  // また、既に消費済み（consumed）の入力に遅れて届いた ASR は「安全に無視できるもの」として識別され、
  // エラーにならず通話も続く。文字起こし本文はデバッグ情報に含めない。
  it('distinguishes local cancellation metadata and identifies safely ignored late ASR input', async () => {
    const socket = new FakeSocket();
    const events: Array<Record<string, unknown>> = [];
    const onError = vi.fn();
    const session = await connect(socket, {
      onProtocolDebug: (event) => events.push(event),
      onError,
    });
    commitFinalInput(socket, 'debug-old-input', 'old input');
    responseCreated(socket, 'debug-old-response');
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'new-speech-debug',
      item_id: 'debug-new-input',
    });
    responseDone(socket, 'debug-old-response', 'cancelled');
    expect(events.at(-1)).toMatchObject({
      responseId: 'debug-old-response',
      responseStatus: 'cancelled',
      responseCancelled: true,
      cancellationReason: 'user_interrupted',
    });
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'late-old-asr-debug',
      item_id: 'debug-old-input',
      transcript: 'PRIVATE_LATE_ASR',
    });
    expect(events.at(-1)).toMatchObject({
      hasCommittedInputItem: false,
      hasConsumedInputItem: true,
    });
    expect(JSON.stringify(events)).not.toContain('PRIVATE_LATE_ASR');
    expect(onError).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(socket.OPEN);
    session.close({ discardPendingInput: true });
  });

  // 【補足】デバッグ情報が秘密や個人情報を漏らさないことの検証。サーバーイベントにあらゆる場所に目印文字列
  // （SENSITIVE_SENTINEL）や API キーを仕込み、出力された events に一切含まれないことを確認する。
  // - 本文（transcript / prompt / audio / image / text）、エラー詳細（status_details）は出さない。
  // - 未知の content type、ANSI 制御文字を含む ID、上限 maxIdentifierChars を超える ID は捨てる（undefined）。
  // デバッグログは外部に共有されることがあるため、「出してよいものだけを選んで出す」方針を固定している。
  it('omits protocol payloads, sensitive fields and unrecognized or oversized diagnostic identifiers', async () => {
    const socket = new FakeSocket();
    const events: Array<Record<string, unknown>> = [];
    const onError = vi.fn();
    const session = await connect(socket, {
      onProtocolDebug: (event) => events.push(event),
      onError,
    });
    const sentinel = 'SENSITIVE_SENTINEL';
    socket.message({
      type: 'conversation.item.created',
      event_id: 'safe-event',
      transcript: sentinel,
      prompt: sentinel,
      audio: sentinel,
      image: sentinel,
      api_key: 'sk-test',
      item: {
        id: 'safe-item',
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: sentinel },
          { type: 'input_image', image: sentinel },
          { type: 'input_audio', audio: sentinel },
          { type: sentinel, transcript: sentinel },
        ],
      },
    });
    socket.message({
      type: 'conversation.item.created',
      event_id: `\u001b[31m${sentinel}`,
      item: {
        id: `item-sk-test-${sentinel}`,
        type: sentinel,
        role: sentinel,
        content: [{ type: sentinel, text: sentinel }],
      },
    });
    socket.message({
      type: 'conversation.item.created',
      event_id: 'x'.repeat(QWEN_REALTIME_LIMITS.maxIdentifierChars + 1),
      item: { id: 'y'.repeat(QWEN_REALTIME_LIMITS.maxIdentifierChars + 1) },
    });
    expect(session.respondToProactiveEvent(sentinel)).toBe(true);
    responseCreated(socket, 'safe-response');
    socket.message({
      type: 'response.done',
      event_id: 'safe-done',
      response: {
        id: 'safe-response',
        status: 'cancelled',
        output: [{ text: sentinel, audio: sentinel }],
        status_details: {
          type: sentinel,
          reason: sentinel,
          error: { code: sentinel, message: sentinel, api_key: 'sk-test' },
        },
      },
    });
    socket.message({ type: sentinel, transcript: sentinel });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(sentinel);
    expect(serialized).not.toContain('sk-test');
    expect(serialized).not.toContain('test instructions');
    expect(serialized).not.toContain('status_details');
    expect(serialized).not.toContain('error');
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({
      eventId: 'safe-event',
      itemId: 'safe-item',
      contentKinds: ['input_text', 'input_image', 'input_audio'],
    });
    expect(events[1]?.['eventId']).toBeUndefined();
    expect(events[1]?.['itemId']).toBeUndefined();
    expect(events[1]?.['role']).toBeUndefined();
    expect(events[1]?.['itemType']).toBeUndefined();
    expect(events[2]?.['eventId']).toBeUndefined();
    expect(events[2]?.['itemId']).toBeUndefined();
    expect(events[4]?.['statusReason']).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    session.close({ discardPendingInput: true });
  });

  // 【補足】一度も committed されていない発話 ID の文字起こし完了（孤立した final）が届いた場合の検証。
  // これはプロトコル違反なので致命エラー（unattributed_final_transcript）で通話を終えるが、
  // エラー通知の前にデバッグ情報を記録すること（順序 ['debug', 'error']）と、その文字起こしを
  // 確定入力として受け入れない（onInputCommitted が呼ばれない）ことを確認する。
  it('records orphan final attribution before failure without accepting an uncommitted transcript', async () => {
    const socket = new FakeSocket();
    const events: Array<Record<string, unknown>> = [];
    const order: string[] = [];
    const onError = vi.fn(() => order.push('error'));
    const onInputCommitted = vi.fn();
    const session = await connect(socket, {
      onProtocolDebug: (event) => {
        events.push(event);
        order.push('debug');
      },
      onInputCommitted,
      onError,
    });
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'orphan-debug',
      item_id: 'never-committed-debug',
      transcript: 'PRIVATE_TRANSCRIPT',
    });
    expect(order).toEqual(['debug', 'error']);
    expect(events[0]).toMatchObject({
      itemId: 'never-committed-debug',
      pendingSpeechItems: 0,
      committedInputItems: 0,
      hasPendingSpeechItem: false,
      hasCommittedInputItem: false,
      hasConsumedInputItem: false,
    });
    expect(JSON.stringify(events)).not.toContain('PRIVATE_TRANSCRIPT');
    expect(onInputCommitted).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'unattributed_final_transcript' }),
    );
    await expect(session.closed).resolves.toMatchObject({ reason: 'error' });
  });

  // 【補足】デバッグ観測コールバックの有無や、それが例外を投げても、プロトコル上の挙動が変わらないことの検証。
  // 2 つのセッション（観測なし / 例外を投げる観測あり）に同じイベントを流し、送信内容（event_id はランダムなので除く）と
  // 文字起こし履歴が完全に一致することを確認する。デバッグ機能が本番の挙動に副作用を持たないことの保証。
  // `const { event_id: _eventId, ...message } = ...` は分割代入で event_id だけを取り除き残りを message にまとめる書き方。
  it('keeps protocol behavior identical with no debug observer or a throwing observer', async () => {
    const socket = new FakeSocket();
    const throwingSocket = new FakeSocket();
    const onError = vi.fn();
    const throwingError = vi.fn();
    const onProtocolDebug = vi.fn(() => {
      throw new Error('observer failure');
    });
    const session = await connect(socket, { onError });
    const throwingSession = await connect(throwingSocket, {
      onProtocolDebug,
      onError: throwingError,
    });
    for (const current of [socket, throwingSocket]) {
      commitFinalInput(current, 'healthy-debug', 'healthy input');
      responseCreated(current, 'healthy-debug-response');
      responseDone(current, 'healthy-debug-response');
    }
    expect(onProtocolDebug).toHaveBeenCalledTimes(4);
    expect(throwingError).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(socket.OPEN);
    expect(throwingSocket.readyState).toBe(throwingSocket.OPEN);
    const withoutIds = (current: FakeSocket) =>
      current.sent.map((entry) => {
        const { event_id: _eventId, ...message } = sentJsonEntry(entry);
        return message;
      });
    expect(withoutIds(throwingSocket)).toEqual(withoutIds(socket));
    expect(throwingSession.takeTranscriptTail()).toEqual(
      session.takeTranscriptTail(),
    );
    session.close({ discardPendingInput: true });
    throwingSession.close({ discardPendingInput: true });
  });

  // 【補足】deriveQwenOmniRealtimeUrl() の検証。
  // - HTTPS の互換エンドポイント（.../compatible-mode/v1）からは wss://<host>/api-ws/v1/realtime?model=... を作る。
  // - 既に wss:// の URL ならパスと既存クエリを保ったまま model を追加し、モデル名は URL エンコードする。
  it('derives a model-qualified WebSocket URL', () => {
    expect(
      deriveQwenOmniRealtimeUrl(
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'qwen3.5-omni-plus-realtime',
      ),
    ).toBe(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.5-omni-plus-realtime',
    );
    expect(
      deriveQwenOmniRealtimeUrl(
        'wss://example.test/custom/api-ws/v1/realtime?tenant=one',
        'model/with spaces',
      ),
    ).toBe(
      'wss://example.test/custom/api-ws/v1/realtime?tenant=one&model=model%2Fwith+spaces',
    );
  });

  // 【補足】初期 session.update の内容の検証（応答形式、声、tool_choice、指示文、VAD 設定、ツール一覧）。
  // ツールは API 仕様どおり {type, function} だけを送り、ローカル専用フラグ（capturesTranscript / continuesResponse）は
  // 送らない。未知のフィールドを送ると API に拒否される可能性があるため。
  it('sends the configured instructions and wire-shaped tools in session.update', async () => {
    const socket = new FakeSocket();
    await connect(socket);

    const update = sentJson(socket, 0);
    expect(update['type']).toBe('session.update');
    const session = update['session'] as Record<string, unknown>;
    expect(session['modalities']).toEqual(['text', 'audio']);
    expect(session['voice']).toBe('Tina');
    expect(session['tool_choice']).toBe('auto');
    expect(session['instructions']).toBe('test instructions');
    expect(session['turn_detection']).toEqual({
      type: 'semantic_vad',
      create_response: false,
      interrupt_response: true,
    });
    // The wire shape carries only {type, function}: local-only behavior
    // flags must be stripped.
    // 送信形式（wire shape）は {type, function} だけ。ローカル専用の挙動フラグは取り除かなければならない。
    expect(session['tools']).toEqual([
      { type: 'function', function: HANDOFF_TOOL.function },
      { type: 'function', function: LIST_TOOL.function },
      { type: 'function', function: APPSHOT_TOOL.function },
      { type: 'function', function: CREATE_PROACTIVE_MONITOR_TOOL.function },
      { type: 'function', function: REMAIN_SILENT_DEF.function },
    ]);
    for (const tool of session['tools'] as Array<Record<string, unknown>>) {
      expect('capturesTranscript' in tool).toBe(false);
      expect('continuesResponse' in tool).toBe(false);
    }
  });

  // 【補足】画像（カメラ/画面のフレーム）は、最初の音声を送るまでは送らず捨てる（audio_not_started として通知）ことの検証。
  // Realtime API の仕様上、音声より先の画像は受け付けられないため。音声送信後は input_image_buffer.append で送られる。
  // 0xff 0xd8 … 0xff 0xd9 は JPEG の開始/終了マーカーで、最小の「JPEG らしい」データとして使っている。
  it('sends bounded JPEG frames only after the first audio append', async () => {
    const socket = new FakeSocket();
    const callbacks = { onImageDropped: vi.fn() };
    const session = await connect(socket, callbacks);
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

    expect(session.pushImage(image)).toBe(false);
    expect(callbacks.onImageDropped).toHaveBeenCalledWith({
      callEpoch: 7,
      reason: 'audio_not_started',
      bufferedBytes: 0,
    });
    expect(session.pushAudio(new Uint8Array([1, 0]))).toBe(true);
    expect(session.pushImage(image)).toBe(true);

    expect(sentTypes(socket)).toEqual([
      'session.update',
      'input_audio_buffer.append',
      'input_image_buffer.append',
    ]);
    expect(sentJson(socket, 2)).toMatchObject({
      type: 'input_image_buffer.append',
      image,
    });
  });

  // 【補足】base64 でないデータや、上限 maxInputImageBytes を超える JPEG は例外で拒否されることの検証。
  // 上限超えのケースは JPEG マーカーを正しく付けて「サイズだけが違反」の状態にしている。
  it('rejects malformed and oversized image frames', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);
    session.pushAudio(new Uint8Array([1, 0]));

    expect(() => session.pushImage('not-base64')).toThrow(
      'bounded JPEG base64 frame',
    );
    const oversized = Buffer.alloc(QWEN_REALTIME_LIMITS.maxInputImageBytes + 1);
    oversized[0] = 0xff;
    oversized[1] = 0xd8;
    oversized[oversized.length - 2] = 0xff;
    oversized[oversized.length - 1] = 0xd9;
    expect(() => session.pushImage(oversized.toString('base64'))).toThrow(
      'bounded JPEG base64 frame',
    );
  });

  // 【補足】ツールを使わない普通の会話 1 往復の基本フローの検証。
  // 1. ユーザー発話が確定すると、クライアントが response.create を送る（VAD の create_response=false なので自動では応答しない）。
  // 2. サーバーの応答（文字起こし delta/done、音声 delta/done、response.done）がそれぞれのコールバックへ渡る。
  //    音声は base64 からバイト列（Uint8Array）に戻されて onOutputAudioDelta に届く。
  // 3. 応答の authority は 'direct'（ユーザーの実発話への応答）で、入力アイテム ID と結び付いている。
  // 4. 応答完了時に「ユーザー発言 + アシスタント発言」の組が onDirectTranscript で一度だけ上位へ渡り、
  //    渡し済みなので takeTranscriptTail() は空になる。
  it('lets Realtime answer an ordinary turn directly', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseCreated: vi.fn(),
      onOutputTextDelta: vi.fn(),
      onOutputTextDone: vi.fn(),
      onOutputAudioDelta: vi.fn(),
      onOutputAudioDone: vi.fn(),
      onResponseDone: vi.fn(),
      onDirectTranscript: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-direct', '你好');
    responseCreated(socket, 'response-direct');
    socket.message({
      type: 'response.audio_transcript.delta',
      response_id: 'response-direct',
      item_id: 'assistant-direct',
      delta: '你好！',
    });
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-direct',
      item_id: 'assistant-direct',
      transcript: '你好！',
    });
    socket.message({
      type: 'response.output_audio.delta',
      response_id: 'response-direct',
      item_id: 'assistant-direct',
      delta: Buffer.from([1, 0, 2, 0]).toString('base64'),
    });
    socket.message({
      type: 'response.output_audio.done',
      response_id: 'response-direct',
      item_id: 'assistant-direct',
    });
    responseDone(socket, 'response-direct');

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-direct',
        inputItemId: 'input-direct',
        authority: 'direct',
      }),
    );
    expect(callbacks.onOutputTextDone).toHaveBeenCalledWith(
      expect.objectContaining({ text: '你好！', source: 'audio_transcript' }),
    );
    expect(callbacks.onOutputAudioDelta).toHaveBeenCalledWith(
      expect.objectContaining({ audio: new Uint8Array([1, 0, 2, 0]) }),
    );
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({ responseId: 'response-direct' }),
    );
    expect(callbacks.onDirectTranscript).toHaveBeenCalledWith({
      callEpoch: 7,
      responseId: 'response-direct',
      inputItemId: 'input-direct',
      entries: [
        { role: 'user', text: '你好' },
        { role: 'assistant', text: '你好！' },
      ],
    });
    expect(session.takeTranscriptTail()).toEqual([]);
    expect(sentTypes(socket)).toEqual(['session.update', 'response.create']);
  });

  // 【補足】onDirectTranscript が設定されていない場合、直接応答の会話は内部に残り、takeTranscriptTail() で
  // 一度だけ取り出せる（2 回目は空）ことの検証。会話記録が失われず、かつ二重に渡らないことを保証する。
  it('returns undelivered direct dialogue once when no transcript callback is configured', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);

    commitFinalInput(socket, 'input-direct', '你好');
    responseCreated(socket, 'response-direct');
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-direct',
      transcript: '你好！',
    });
    responseDone(socket, 'response-direct');

    expect(session.takeTranscriptTail()).toEqual([
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '你好！' },
    ]);
    expect(session.takeTranscriptTail()).toEqual([]);
  });

  // 【補足】response.done に response.id が無い（プロバイダーが省略した）場合、現在実行中の応答の終了とみなす。
  // プロバイダーの実装差に対する耐性の確認。
  it('uses the active response when response.done omits its identifier', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-direct', '你好');
    responseCreated(socket, 'response-direct');
    socket.message({
      type: 'response.done',
      event_id: 'response-direct-done',
      response: { status: 'completed' },
    });

    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-direct',
        inputItemId: 'input-direct',
        status: 'completed',
      }),
    );
  });

  // 【補足】既に終わった応答の後に ID 無しの response.done がもう一度届いた場合は、重複として無視する
  // （stale_response を通知、onResponseDone は 1 回だけ）。その後の新しい発話とツール呼び出しも通常どおり処理できる。
  it('ignores an idless duplicate response.done after a completed response', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onIgnoredEvent: vi.fn(),
      onResponseDone: vi.fn(),
      onFunctionCall: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-direct', '你好');
    responseCreated(socket, 'response-direct');
    responseDone(socket, 'response-direct');
    socket.message({
      type: 'response.done',
      event_id: 'response-direct-late-done',
      response: { status: 'completed' },
    });

    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onResponseDone).toHaveBeenCalledOnce();
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'response.done',
        reason: 'stale_response',
      }),
    );

    commitFinalInput(socket, 'input-handoff', '检查当前页面');
    responseCreated(socket, 'response-handoff');
    functionCall(
      socket,
      'response-handoff',
      'call-handoff',
      'handoff',
      JSON.stringify({ task: '检查当前页面' }),
    );
    expect(callbacks.onFunctionCall).toHaveBeenCalledOnce();
  });

  // 【補足】一度も応答が無いのに ID 無しの response.done が届くのは、どの応答のものか判断できないプロトコル違反。
  // invalid_response の致命エラーで通話を閉じることを確認する。
  it('rejects an idless response.done when no response has completed', async () => {
    const socket = new FakeSocket();
    const callbacks = { onError: vi.fn() } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    socket.message({
      type: 'response.done',
      event_id: 'orphan-response-done',
      response: { status: 'completed' },
    });

    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'invalid_response' }),
    );
    await expect(session.closed).resolves.toMatchObject({ reason: 'error' });
  });

  // 【補足】capturesTranscript 付きのツール（handoff）が呼ばれたときの検証。
  // - onFunctionCall に引数と、それまでのユーザー発話（activeTranscript）が渡る。これが作業依頼の文脈として
  //   バックエンドのコーディングセッションへ渡される。
  // - この応答の会話は委譲済みなので直接応答の記録（takeTranscriptTail）には入らない。
  // - continuesResponse ではないので、受付票を返しても「続きを話して」の response.create は送らない
  //   （handoff の前に既に「やっておきます」と話しているので、重ねて話す必要がない）。
  // - 応答の実行中に返した受付票は保留され、response.done の直後に function_call_output として送られる。
  //   実行中の応答に会話アイテムを差し込むと、サーバー側の応答と順序が乱れるため。
  it('dispatches a capturing tool without a redundant receipt continuation', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseCreated: vi.fn(),
    };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-handoff', '查看当前仓库');
    responseCreated(socket, 'response-handoff');
    functionCall(
      socket,
      'response-handoff',
      'call-handoff',
      'handoff',
      JSON.stringify({ task: '查看当前仓库' }),
    );

    expect(callbacks.onFunctionCall).toHaveBeenCalledWith(
      expect.objectContaining({
        callEpoch: 7,
        responseId: 'response-handoff',
        inputItemId: 'input-handoff',
        callId: 'call-handoff',
        name: 'handoff',
        arguments: JSON.stringify({ task: '查看当前仓库' }),
        activeTranscript: [{ role: 'user', text: '查看当前仓库' }],
      }),
    );
    const event = callbacks.onFunctionCall.mock.calls[0]![0] as {
      arguments: string;
    };
    expect(JSON.parse(event.arguments)).toEqual({ task: '查看当前仓库' });
    // The captured turn is delegated and stays out of the direct collection.
    // 文字起こしを取り出したターンは委譲済みなので、直接応答の会話記録には含めない。
    expect(session.takeTranscriptTail()).toEqual([]);

    // Output submitted before the response completes is held back...
    // 応答が終わる前に返された結果は、いったん保留される…
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-handoff' },
        '仓库检查完成。',
      ),
    ).toBe(true);
    expect(sentTypes(socket)).toEqual(['session.update', 'response.create']);

    // ...and flushed right after response.done.
    // …そして response.done の直後にまとめて送られる。
    responseDone(socket, 'response-handoff');
    await Promise.resolve();
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
    ]);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'function_call_output',
      call_id: 'call-handoff',
      output: '仓库检查完成。',
    });
  });

  // 【補足】continuesResponse 付きツール appshot（On Demand で 1 フレーム取得）の検証。
  // 受付票（asset 参照）を function_call_output で返したあと、もう一度 response.create を送り、
  // モデルにその結果を踏まえて話させる（tool continuation）。
  // 画像の中身はクライアントから input_image_buffer で注入しない（asset 参照だけ返す）こと、
  // 音声バッファの commit や設定の再送もしないことも確認する。
  it('returns an on-demand appshot through the normal tool continuation', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-appshot', '看一下当前画面');
    responseCreated(socket, 'response-appshot');
    functionCall(socket, 'response-appshot', 'call-appshot', 'appshot', '{}');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-appshot' },
        '{"status":"ok","source":"camera","asset":"asset_1"}',
      ),
    ).toBe(true);

    responseDone(socket, 'response-appshot');
    await Promise.resolve();

    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'function_call_output',
      call_id: 'call-appshot',
      output: '{"status":"ok","source":"camera","asset":"asset_1"}',
    });
    expect(sentTypes(socket)).not.toContain('input_image_buffer.append');
    expect(sentTypes(socket)).not.toContain('input_audio_buffer.commit');
    expect(
      socket.sent
        .map(sentJsonEntry)
        .filter((event) => event['type'] === 'session.update'),
    ).toHaveLength(1);
  });

  // 【補足】ユーザーの直接依頼から始まった appshot の続き（continuation）応答では、引き続き通常ツール
  // （handoff）を呼べることの検証。「画面を見てから作業を依頼する」流れが途中で権限切れにならないようにする。
  it('preserves ordinary tool authority through a direct Appshot continuation', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-appshot-handoff', '看一下画面并继续处理');
    responseCreated(socket, 'response-appshot-handoff');
    functionCall(
      socket,
      'response-appshot-handoff',
      'call-appshot-handoff',
      'appshot',
      '{}',
    );
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-appshot-handoff' },
        '{"status":"ok","asset":"asset_1"}',
      ),
    ).toBe(true);
    responseDone(socket, 'response-appshot-handoff');
    await Promise.resolve();

    responseCreated(socket, 'response-appshot-handoff-receipt');
    callbacks.onFunctionCall.mockClear();
    functionCall(
      socket,
      'response-appshot-handoff-receipt',
      'call-handoff-after-appshot',
      'handoff',
      JSON.stringify({
        task: '看一下画面并继续处理',
        input_refs: ['asset_1'],
      }),
    );

    expect(callbacks.onFunctionCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-appshot-handoff-receipt',
        callId: 'call-handoff-after-appshot',
        name: 'handoff',
      }),
    );
  });

  // 【補足】プロアクティブ通知への応答や、バックエンドからの読み上げ依頼（speakToUser）による応答は、
  // ユーザー本人の依頼ではないため、通常ツール（session_list 等）を実行させないことの検証。
  // 呼び出しは onFunctionCall に渡さず、status: 'error' の結果を返すだけで、続きの response.create も送らない
  // （response.create は最初の 1 回だけ）。通知内容を悪用したプロンプトインジェクションでツールが動くのを防ぐ。
  it('rejects ordinary tools from Proactive and backend speech responses', async () => {
    for (const authority of ['proactive', 'backend_speech'] as const) {
      const socket = new FakeSocket();
      const callbacks = { onFunctionCall: vi.fn() };
      const session = await connect(socket, callbacks);
      const accepted =
        authority === 'proactive'
          ? session.respondToProactiveEvent('A monitored event.')
          : session.speakToUser('A backend update.');
      expect(accepted).toBe(true);

      const responseId = `response-${authority}-ordinary-tool`;
      const callId = `call-${authority}-session-list`;
      responseCreated(socket, responseId);
      functionCall(socket, responseId, callId, 'session_list', '{}');
      responseDone(socket, responseId);
      await Promise.resolve();

      expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
      const rejection = socket.sent
        .map(sentJsonEntry)
        .map((entry) => entry['item'] as Record<string, unknown> | undefined)
        .find((item) => item?.['call_id'] === callId);
      expect(JSON.parse(String(rejection?.['output']))).toMatchObject({
        status: 'error',
      });
      expect(
        sentTypes(socket).filter((type) => type === 'response.create'),
      ).toHaveLength(1);
      session.close({ discardPendingInput: true });
    }
  });

  // 【補足】クライアントが要求しておらず、マイク入力にも紐づかない応答（サーバーが勝手に始めた応答）からの
  // ツール呼び出しも拒否することの検証。ユーザー発話という根拠が無い応答には実行権限を与えない。
  it('rejects ordinary tools from an unsolicited response without microphone input', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    await connect(socket, callbacks);

    responseCreated(socket, 'response-unsolicited-handoff');
    functionCall(
      socket,
      'response-unsolicited-handoff',
      'call-unsolicited-handoff',
      'handoff',
      JSON.stringify({ task: 'must not run' }),
    );
    responseDone(socket, 'response-unsolicited-handoff');
    await Promise.resolve();

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    const rejection = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .find((item) => item?.['call_id'] === 'call-unsolicited-handoff');
    expect(JSON.parse(String(rejection?.['output']))).toMatchObject({
      status: 'error',
    });
  });

  // 【補足】appshot の受付票がまだ返っていない（応答は終わったが続きの応答待ち）状態では、
  // プロアクティブ修復（requestProactiveRepair）を受け付けない（false）ことの検証。
  // 修復は「完全に何もしていない状態」でだけ実行する設計で、ここで割り込むと appshot の続きの応答が
  // 修復応答と取り違えられてしまうため。受付票が返ると通常どおり続きの response.create が送られる。
  it('defers Proactive repair until a delayed Appshot receipt starts its continuation', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-delayed-appshot', '看一下当前画面');
    responseCreated(socket, 'response-delayed-appshot');
    functionCall(
      socket,
      'response-delayed-appshot',
      'call-delayed-appshot',
      'appshot',
      '{}',
    );
    responseDone(socket, 'response-delayed-appshot');

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(false);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);

    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-delayed-appshot' },
        '{"status":"ok","source":"camera","asset":"asset_1"}',
      ),
    ).toBe(true);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
    responseCreated(socket, 'response-delayed-appshot-receipt');
    expect(callbacks.onFunctionCall).toHaveBeenCalledOnce();
  });

  // 【補足】プロアクティブ用ツール（create_proactive_monitor）であっても、プロアクティブ通知や読み上げ依頼から
  // 生まれた合成応答（synthetic response）からは実行させないことの検証。エラーの function_call_output を返すが、
  // 続きの response.create は送らない（送信回数が呼び出し前から増えない）。
  // 通知への応答が新たな監視を作り、それがまた通知を生む…という自己増殖ループを防ぐ意味もある【推測】。
  it('rejects Proactive tools from synthetic responses without continuing', async () => {
    for (const authority of ['proactive', 'backend_speech'] as const) {
      const socket = new FakeSocket();
      const callbacks = { onFunctionCall: vi.fn() };
      const session = await connect(socket, callbacks);
      const responseId = `response-${authority}`;
      let requestAccepted: boolean;

      if (authority === 'proactive') {
        requestAccepted = session.respondToProactiveEvent('A monitored event.');
      } else {
        requestAccepted = session.speakToUser('A backend update.');
      }
      expect(requestAccepted).toBe(true);

      responseCreated(socket, responseId);
      callbacks.onFunctionCall.mockClear();
      const responseCreateCount = sentTypes(socket).filter(
        (type) => type === 'response.create',
      ).length;
      const callId = `call-${authority}-proactive-tool`;
      functionCall(
        socket,
        responseId,
        callId,
        'create_proactive_monitor',
        '{}',
      );
      responseDone(socket, responseId);
      await Promise.resolve();

      expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
      const rejection = socket.sent
        .map(sentJsonEntry)
        .map((entry) => entry['item'] as Record<string, unknown> | undefined)
        .find((item) => item?.['call_id'] === callId);
      expect(rejection).toMatchObject({
        type: 'function_call_output',
        call_id: callId,
      });
      expect(JSON.parse(String(rejection?.['output']))).toMatchObject({
        status: 'error',
      });
      expect(
        sentTypes(socket).filter((type) => type === 'response.create'),
      ).toHaveLength(responseCreateCount);
      session.close({ discardPendingInput: true });
    }
  });

  it.each([
    ['list_proactive_tasks', 'cancel_proactive_task', '{"status":"ok"}'],
    ['appshot', 'create_proactive_monitor', '{"status":"ok"}'],
    [
      'create_proactive_monitor',
      'create_proactive_monitor',
      '{"status":"error"}',
    ],
  ])(
    // 【補足】ユーザー発話から始まったツールの連鎖（1 つ目のツール → 続きの応答 → 2 つ目のツール）で、
    // マイク入力に由来する実行権限（microphone authority）が続きの応答にも引き継がれることの検証。
    // 1 つ目の受付票が error でも権限は失われない。各組み合わせ（[1 つ目, 2 つ目, 受付票]）で、
    // 2 つ目の呼び出しも元の入力アイテム（input-chain）に紐づいて onFunctionCall に渡り、
    // response.create が計 3 回（最初の応答 + 続き 2 回）送られることを確認する。
    'preserves microphone authority through %s then %s',
    async (first, next, receipt) => {
      const socket = new FakeSocket();
      const callbacks = { onFunctionCall: vi.fn() };
      const session = await connect(socket, callbacks, {}, [
        APPSHOT_TOOL,
        ...PROACTIVE_SESSION_TOOLS,
      ]);
      commitFinalInput(socket, 'input-chain', 'Complete the requested task.');
      responseCreated(socket, 'response-chain-1');
      functionCall(socket, 'response-chain-1', 'call-chain-1', first!, '{}');
      expect(
        session.submitFunctionOutput(
          { callEpoch: 7, callId: 'call-chain-1' },
          receipt!,
        ),
      ).toBe(true);
      responseDone(socket, 'response-chain-1');
      await Promise.resolve();

      responseCreated(socket, 'response-chain-2');
      functionCall(socket, 'response-chain-2', 'call-chain-2', next!, '{}');
      expect(callbacks.onFunctionCall).toHaveBeenCalledTimes(2);
      expect(callbacks.onFunctionCall).toHaveBeenLastCalledWith(
        expect.objectContaining({
          callId: 'call-chain-2',
          name: next,
          inputItemId: 'input-chain',
        }),
      );
      expect(
        session.submitFunctionOutput(
          { callEpoch: 7, callId: 'call-chain-2' },
          '{"status":"ok"}',
        ),
      ).toBe(true);
      responseDone(socket, 'response-chain-2');
      await Promise.resolve();
      expect(
        sentTypes(socket).filter((type) => type === 'response.create'),
      ).toHaveLength(3);
      session.close({ discardPendingInput: true });
    },
  );

  // 【補足】ユーザーの直接依頼（「ビルドを見張って」）から呼ばれたプロアクティブ用ツールは通常どおり実行され、
  // continuesResponse なので受付票の後に続きの response.create が送られることの検証。
  it('dispatches a Proactive tool from a direct response', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-create-monitor', '帮我盯着构建');
    responseCreated(socket, 'response-create-monitor');
    functionCall(
      socket,
      'response-create-monitor',
      'call-create-monitor',
      'create_proactive_monitor',
      '{}',
    );
    expect(callbacks.onFunctionCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-create-monitor',
        callId: 'call-create-monitor',
        name: 'create_proactive_monitor',
      }),
    );

    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-create-monitor' },
        '{"status":"running"}',
      ),
    ).toBe(true);
    responseDone(socket, 'response-create-monitor');
    await Promise.resolve();
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】クライアントが要求していない（マイク入力も無い）応答からのプロアクティブ用ツール呼び出しは拒否され、
  // 続きの応答も作らない（response.create が 0 回）ことの検証。
  it('rejects a Proactive tool from an unsolicited response without microphone input', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    await connect(socket, callbacks);

    responseCreated(socket, 'response-unsolicited');
    functionCall(
      socket,
      'response-unsolicited',
      'call-unsolicited-monitor',
      'create_proactive_monitor',
      '{}',
    );
    responseDone(socket, 'response-unsolicited');
    await Promise.resolve();

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    const rejection = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .find((item) => item?.['call_id'] === 'call-unsolicited-monitor');
    expect(rejection).toMatchObject({
      type: 'function_call_output',
      call_id: 'call-unsolicited-monitor',
    });
    expect(JSON.parse(String(rejection?.['output']))).toMatchObject({
      status: 'error',
    });
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(0);
  });

  // 【補足】1 つの応答の中で複数のツールが呼ばれた場合、それぞれ独立して onFunctionCall に渡ることの検証。
  // 会話の文字起こし（activeTranscript）は最初の capturesTranscript ツール（handoff）にだけ渡り、
  // 2 つ目（session_list）は空になる（同じ発話を二重に委譲しないため）。
  // 受付票は呼び出しごとに function_call_output として送られ、続きの response.create は全部揃ってから 1 回だけ送られる。
  it('dispatches multiple function calls in one response independently', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-multi', '并行处理');
    responseCreated(socket, 'response-multi');
    functionCall(
      socket,
      'response-multi',
      'call-a',
      'handoff',
      JSON.stringify({ task: '并行处理' }),
    );
    functionCall(socket, 'response-multi', 'call-b', 'session_list', '{}');

    expect(callbacks.onFunctionCall).toHaveBeenCalledTimes(2);
    expect(callbacks.onFunctionCall).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        callId: 'call-a',
        name: 'handoff',
        activeTranscript: [{ role: 'user', text: '并行处理' }],
      }),
    );
    expect(callbacks.onFunctionCall).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        callId: 'call-b',
        name: 'session_list',
        arguments: '{}',
        activeTranscript: [],
      }),
    );

    responseDone(socket, 'response-multi');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-a' },
        'A 完成',
      ),
    ).toBe(true);
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-b' },
        'B 完成',
      ),
    ).toBe(true);

    const outputs = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .filter((item) => item?.['type'] === 'function_call_output');
    expect(outputs).toEqual([
      { type: 'function_call_output', call_id: 'call-a', output: 'A 完成' },
      { type: 'function_call_output', call_id: 'call-b', output: 'B 完成' },
    ]);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】capturesTranscript でないツール（session_list）だけが呼ばれた応答は委譲扱いにならず、
  // その会話は通常の直接応答として記録される（takeTranscriptTail で取り出せる）ことの検証。
  it('keeps non-capturing tool turns inside the direct transcript flow', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-list', '列出会话');
    responseCreated(socket, 'response-list');
    functionCall(socket, 'response-list', 'call-list', 'session_list', '{}');

    expect(callbacks.onFunctionCall).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'call-list',
        name: 'session_list',
        arguments: '{}',
        activeTranscript: [],
      }),
    );

    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-list',
      transcript: '好的，这是会话列表。',
    });
    responseDone(socket, 'response-list');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-list' },
        '会话：alpha',
      ),
    ).toBe(true);
    expect(sentTypes(socket)).toContain('response.create');

    // The response stayed `direct`, so its dialogue is still collected.
    // 応答は `direct` のままなので、その会話は引き続き記録対象になる。
    expect(session.takeTranscriptTail()).toEqual([
      { role: 'user', text: '列出会话' },
      { role: 'assistant', text: '好的，这是会话列表。' },
    ]);
  });

  // 【補足】モデルが「何も話さない」ことを選ぶ特別なツール remain_silent の検証。
  // 上位（onFunctionCall）には渡さず、セッション内部で空文字の function_call_output を返すだけで処理を終える。
  // 続きの response.create も送らない（黙ると決めたのに続きを話させては意味がないため）。
  it('handles remain_silent without dispatching a function call', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-silent', '');
    responseCreated(socket, 'response-silent');
    functionCall(
      socket,
      'response-silent',
      'call-silent',
      REMAIN_SILENT_TOOL_NAME,
      '{}',
    );
    responseDone(socket, 'response-silent');
    await Promise.resolve();

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'function_call_output',
      call_id: 'call-silent',
      output: '',
    });
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
    ]);
  });

  // 【補足】宣言されていないツール名（missing_tool）が呼ばれた場合、上位には渡さず
  // 'Unknown tool' のエラー結果を返すことの検証（通話エラーにはしない）。
  // 同じ応答内の正しいツール（handoff）は影響を受けず、受付票を返せば通常どおり続きの応答が作られる。
  it('answers unknown tools with an error receipt instead of dispatching them', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onError: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-screen', '查看屏幕');
    responseCreated(socket, 'response-screen');
    functionCall(
      socket,
      'response-screen',
      'call-screen',
      'handoff',
      JSON.stringify({ task: '查看屏幕' }),
    );
    functionCall(
      socket,
      'response-screen',
      'call-unknown',
      'missing_tool',
      '{}',
    );
    responseDone(socket, 'response-screen');
    await Promise.resolve();

    expect(callbacks.onFunctionCall).toHaveBeenCalledTimes(1);
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'function_call_output',
      call_id: 'call-unknown',
      output: JSON.stringify({
        status: 'error',
        note: 'Unknown tool: missing_tool',
      }),
    });
    // The declared call in the same response is still completable.
    // 同じ応答内の宣言済みツールの呼び出しは、引き続き完了させられる。
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-screen' },
        '屏幕已读取。',
      ),
    ).toBe(true);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】submitFunctionOutput() が「古い/無効な参照」を拒否し、何も送らないことの検証。拒否されるのは次の 4 ケース:
  // 1. 存在しない call_id  2. 通話世代（callEpoch）の違い（前の通話向けの結果を取り違えないため）
  // 3. 引数がまだストリーミング中で振り分け前の呼び出し  4. 同じ呼び出しへの二重送信
  // それぞれ onIgnoredEvent（stale_call）で通知され、実際に送られる function_call_output は正しい 1 件だけ。
  it('rejects stale function outputs without sending anything', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onIgnoredEvent: vi.fn(),
      onFunctionCall: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    // Unknown call id.
    // 未知の call_id。
    expect(
      session.submitFunctionOutput({ callEpoch: 7, callId: 'missing' }, '内容'),
    ).toBe(false);
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'conversation.item.create',
        reason: 'stale_call',
      }),
    );

    commitFinalInput(socket, 'input-stale', '检查');
    responseCreated(socket, 'response-stale');
    functionCall(
      socket,
      'response-stale',
      'call-stale',
      'handoff',
      JSON.stringify({ task: '检查' }),
    );
    // Wrong epoch.
    // 通話世代（callEpoch）が違う。
    expect(
      session.submitFunctionOutput(
        { callEpoch: 8, callId: 'call-stale' },
        '内容',
      ),
    ).toBe(false);
    // A call whose arguments are still streaming has not been dispatched.
    // 引数がまだストリーミング中の呼び出しは、まだ振り分け（dispatch）されていない。
    socket.message({
      type: 'response.function_call_arguments.delta',
      event_id: 'partial-delta',
      response_id: 'response-stale',
      call_id: 'call-partial',
      delta: '{"task"',
    });
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-partial' },
        '内容',
      ),
    ).toBe(false);

    responseDone(socket, 'response-stale');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-stale' },
        '完成',
      ),
    ).toBe(true);
    // Double submission.
    // 同じ呼び出しへの二重送信（2 回目は拒否される）。
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-stale' },
        '再次',
      ),
    ).toBe(false);
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledTimes(4);

    const outputs = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .filter((item) => item?.['type'] === 'function_call_output');
    expect(outputs).toEqual([
      { type: 'function_call_output', call_id: 'call-stale', output: '完成' },
    ]);
  });

  // 【補足】セッションを閉じた後に届いた受付票は送らず、stale_call として無視することの検証。
  // バックエンド処理が通話終了後に完了するのはよくあるため、閉じたソケットへの送信で例外にしない。
  it('rejects function outputs after the session is closed', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onIgnoredEvent: vi.fn(),
      onFunctionCall: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-late', '检查');
    responseCreated(socket, 'response-late');
    functionCall(
      socket,
      'response-late',
      'call-late',
      'handoff',
      JSON.stringify({ task: '检查' }),
    );
    session.close();

    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-late' },
        '完成',
      ),
    ).toBe(false);
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'stale_call' }),
    );
  });

  // 【補足】ツール結果のサイズ検証: 空文字・空白のみ・上限 maxFunctionOutputChars 超えは RangeError。
  // これは呼び出し側（上位コード）のバグなので例外で知らせる。拒否されても呼び出し自体は残り、後で正しい結果を返せる。
  it('bounds function output size and rejects blank output', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket, { onFunctionCall: vi.fn() });

    commitFinalInput(socket, 'input-bounds', '检查');
    responseCreated(socket, 'response-bounds');
    functionCall(
      socket,
      'response-bounds',
      'call-bounds',
      'handoff',
      JSON.stringify({ task: '检查' }),
    );
    responseDone(socket, 'response-bounds');

    const ref = { callEpoch: 7, callId: 'call-bounds' };
    expect(() => session.submitFunctionOutput(ref, '')).toThrow(RangeError);
    expect(() => session.submitFunctionOutput(ref, '   ')).toThrow(RangeError);
    expect(() =>
      session.submitFunctionOutput(
        ref,
        'x'.repeat(QWEN_REALTIME_LIMITS.maxFunctionOutputChars + 1),
      ),
    ).toThrow(RangeError);
    // The call survives rejected attempts and can still be completed.
    // 拒否された試行の後も呼び出しは残っており、まだ完了させられる。
    expect(session.submitFunctionOutput(ref, '完成')).toBe(true);
  });

  // 【補足】ツールを呼んだ応答が failed で終わった場合、受付票を返していても function_call_output や
  // 続きの response.create は送らないことの検証（送信は初期設定と最初の response.create だけ）。
  // 失敗した応答の続きを話させると、壊れた状態のまま会話が進んでしまうため。
  it('does not continue a failed tool response', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket, { onFunctionCall: vi.fn() });

    commitFinalInput(socket, 'input-failed', '检查');
    responseCreated(socket, 'response-failed');
    functionCall(
      socket,
      'response-failed',
      'call-failed',
      'session_list',
      '{}',
    );
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-failed' },
        '未完成',
      ),
    ).toBe(true);

    responseDone(socket, 'response-failed', 'failed');
    await Promise.resolve();
    expect(sentTypes(socket)).toEqual(['session.update', 'response.create']);
  });

  // 【補足】応答失敗（status_details.error）の詳細が、安全化したうえで onError に渡ることの検証。
  // - メッセージ中の API キー（sk-test）は [REDACTED] に置換される。
  // - code / type / param / status は保持され、invalid_request_error + 400 は 'configuration'（設定・入力の問題）に分類される。
  // - 応答単位の失敗なので fatal: false（通話は続く）。
  it('preserves sanitized provider details for a failed response', async () => {
    const socket = new FakeSocket();
    const callbacks = { onError: vi.fn() } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-provider-failed', '看看这里');
    responseCreated(socket, 'response-provider-failed');
    socket.message({
      type: 'response.done',
      event_id: 'response-provider-failed-done',
      response: {
        id: 'response-provider-failed',
        status: 'failed',
        status_details: {
          error: {
            code: 'invalid_image',
            type: 'invalid_request_error',
            param: 'image',
            status: 400,
            message: 'bad image for sk-test',
          },
        },
      },
    });

    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'bad image for [REDACTED]',
        code: 'invalid_image',
        kind: 'configuration',
        status: 400,
        providerType: 'invalid_request_error',
        param: 'image',
        fatal: false,
      }),
    );
  });

  // 【補足】handoff で作業を委譲し、その完了を speakToUser() で読み上げた後も、
  // 次のユーザー発話には通常の direct 応答として答えられることの検証。
  // onDirectTranscript には最後の雑談（「谢谢」→「不客气。」）だけが渡り、委譲した発話や読み上げは含まれない。
  it('continues direct Realtime conversation after a handoff completes', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseCreated: vi.fn(),
      onOutputTextDone: vi.fn(),
      onDirectTranscript: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-work', '执行任务');
    responseCreated(socket, 'response-work');
    functionCall(
      socket,
      'response-work',
      'call-work',
      'handoff',
      JSON.stringify({ task: '执行任务' }),
    );
    responseDone(socket, 'response-work');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-work' },
        '任务完成。',
      ),
    ).toBe(true);
    session.speakToUser('任务完成。');
    responseCreated(socket, 'response-work-result');
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-work-result',
      transcript: '任务完成。',
    });
    responseDone(socket, 'response-work-result');

    commitFinalInput(socket, 'input-chat', '谢谢');
    responseCreated(socket, 'response-chat');
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-chat',
      transcript: '不客气。',
    });
    responseDone(socket, 'response-chat');

    expect(callbacks.onFunctionCall).toHaveBeenCalledTimes(1);
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-chat',
        inputItemId: 'input-chat',
        authority: 'direct',
      }),
    );
    expect(callbacks.onOutputTextDone).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: '不客气。' }),
    );
    expect(callbacks.onDirectTranscript).toHaveBeenCalledExactlyOnceWith({
      callEpoch: 7,
      responseId: 'response-chat',
      inputItemId: 'input-chat',
      entries: [
        { role: 'user', text: '谢谢' },
        { role: 'assistant', text: '不客气。' },
      ],
    });
  });

  // 【補足】バージイン（barge-in: アシスタントの音声再生中にユーザーが話し始めること）の基本フローの検証。
  // 1. 1 つ目の応答の音声が流れている最中に speech_started → 2 つ目の発話が確定する。
  // 2. VAD 設定 interrupt_response=true によりサーバー側が 1 つ目を自動で止めるので、クライアントは response.cancel を送らない。
  //    また、1 つ目の終了（cancelled）を受け取るまで 2 つ目の response.create は送らない（同時に 1 応答だけ走らせる）。
  // 3. onBargeIn で上位に割り込みを知らせ（スピーカー再生の停止に使う）、1 つ目は cancelled として完了通知される。
  // 4. 置き換え後の 2 つ目の応答は direct として正常に流れ、音声・テキストが上位へ届く（エラーにならない）。
  it('keeps the replacement response alive when VAD interrupts audio', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onBargeIn: vi.fn(),
      onError: vi.fn(),
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(),
      onOutputAudioDelta: vi.fn(),
      onOutputTextDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-first', '先回答第一个问题');
    responseCreated(socket, 'response-first');
    socket.message({
      type: 'response.output_audio.delta',
      response_id: 'response-first',
      item_id: 'assistant-first',
      delta: Buffer.from([1, 0]).toString('base64'),
    });

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started',
      item_id: 'input-second',
    });
    commitFinalInput(socket, 'input-second', '现在回答第二个问题');
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    responseDone(socket, 'response-first', 'cancelled');
    await Promise.resolve();
    responseCreated(socket, 'response-second');
    socket.message({
      type: 'response.output_audio.delta',
      response_id: 'response-second',
      item_id: 'assistant-second',
      delta: Buffer.from([2, 0]).toString('base64'),
    });
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-second',
      item_id: 'assistant-second',
      transcript: '第二个问题的回答。',
    });
    responseDone(socket, 'response-second');

    expect(callbacks.onBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({ responseId: 'response-first' }),
    );
    expect(sentTypes(socket)).not.toContain('response.cancel');
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-second',
        inputItemId: 'input-second',
        authority: 'direct',
      }),
    );
    expect(callbacks.onResponseDone).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        responseId: 'response-first',
        status: 'cancelled',
      }),
    );
    expect(callbacks.onOutputAudioDelta).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-second',
        audio: new Uint8Array([2, 0]),
      }),
    );
    expect(callbacks.onOutputTextDone).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-second',
        text: '第二个问题的回答。',
      }),
    );
    expect(callbacks.onResponseDone).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-second',
        status: 'completed',
      }),
    );
  });

  // 【補足】まだ音声が 1 フレームも出ていない応答に割り込んだ場合も、同じくバージインとして扱うことの検証。
  // コールバックの順序が speech_started → barge_in → response_done であることを確認する
  // （上位が「割り込み発生」を知る前に応答完了を受け取ると、状態の整合が崩れるため）。
  it('interrupts a direct response before its first audio frame', async () => {
    const socket = new FakeSocket();
    const callbackOrder: string[] = [];
    const callbacks = {
      onSpeechStarted: vi.fn(() => callbackOrder.push('speech_started')),
      onBargeIn: vi.fn(() => callbackOrder.push('barge_in')),
      onError: vi.fn(),
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(() => callbackOrder.push('response_done')),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    commitFinalInput(socket, 'input-first', '第一个问题');
    responseCreated(socket, 'response-first');
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'second-started-before-audio',
      item_id: 'input-second',
    });
    commitFinalInput(socket, 'input-second', '第二个问题');
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    responseDone(socket, 'response-first', 'cancelled');
    await Promise.resolve();
    responseCreated(socket, 'response-second');

    expect(callbacks.onBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({ responseId: 'response-first' }),
    );
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-first',
        inputItemId: 'input-first',
        status: 'cancelled',
      }),
    );
    expect(callbackOrder).toEqual([
      'speech_started',
      'barge_in',
      'response_done',
    ]);
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-second',
        inputItemId: 'input-second',
        authority: 'direct',
      }),
    );
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  // 【補足】プロアクティブ応答を要求した直後（response.created 前）にユーザーが話し始め、その応答が
  // キャンセルされた場合の検証。onResponseCreated は呼ばない（実際には始まっていない扱い）が、
  // onResponseDone には authority: 'proactive' と理由 user_interrupted を正しく付けて通知する。
  // 上位（live-session.ts）はこの情報でプロアクティブ通知を再送すべきか判断する【推測】。
  it('preserves Proactive authority when user speech cancels before response.created', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    expect(
      session.respondToProactiveEvent('A monitored condition changed.'),
    ).toBe(true);
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-before-proactive-created',
      item_id: 'input-user-interrupt',
    });
    responseCreated(socket, 'response-proactive-cancelled');
    responseDone(socket, 'response-proactive-cancelled', 'cancelled');

    expect(callbacks.onResponseCreated).not.toHaveBeenCalled();
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-proactive-cancelled',
        status: 'cancelled',
        authority: 'proactive',
        cancellationReason: 'user_interrupted',
      }),
    );
  });

  // 【補足】1 つ目の応答の response.done が来ないまま 2 つ目の応答が始まった（置き換えられた）場合の検証。
  // プロバイダーが done を省略しても、1 つ目を cancelled として確定させ、途中までの会話（「第一个回答。」）を
  // onDirectTranscript で渡す。これが無いと 1 つ目が「実行中」のまま残り、以後の応答処理が詰まってしまう。
  it('finalizes a superseded response when the provider omits its done event', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onResponseDone: vi.fn(),
      onDirectTranscript: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-first', '第一个问题');
    responseCreated(socket, 'response-first');
    socket.message({
      type: 'response.audio_transcript.delta',
      response_id: 'response-first',
      delta: '第一个回答。',
    });

    commitFinalInput(socket, 'input-second', '第二个问题');
    responseCreated(socket, 'response-second');
    socket.message({
      type: 'response.audio_transcript.done',
      response_id: 'response-second',
      transcript: '第二个回答。',
    });
    responseDone(socket, 'response-second');

    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onResponseDone).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        responseId: 'response-first',
        inputItemId: 'input-first',
        status: 'cancelled',
      }),
    );
    expect(callbacks.onResponseDone).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        responseId: 'response-second',
        inputItemId: 'input-second',
        status: 'completed',
      }),
    );
    expect(callbacks.onDirectTranscript).toHaveBeenNthCalledWith(1, {
      callEpoch: 7,
      responseId: 'response-first',
      inputItemId: 'input-first',
      entries: [
        { role: 'user', text: '第一个问题' },
        { role: 'assistant', text: '第一个回答。' },
      ],
    });
    expect(session.takeTranscriptTail()).toEqual([]);
  });

  // 【補足】DashScope が 1 つの発話に対して、クライアントの要求なしに 2 つ目の応答を始める（応答分割）ことがある。
  // その 2 つ目の応答も同じ発話（input-split）に紐づく direct 応答として扱い、ツール実行権限を維持することの検証。
  it('preserves microphone capability across provider-split direct responses', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-split', '帮我盯着构建');
    responseCreated(socket, 'response-split-first');
    // DashScope may start a second response for the same committed turn
    // without another client response.create request.
    // DashScope は、クライアントが response.create を追加で送っていなくても、
    // 同じ確定済みターンに対して 2 つ目の応答を始めることがある。
    responseCreated(socket, 'response-split-second');
    functionCall(
      socket,
      'response-split-second',
      'call-split-monitor',
      'create_proactive_monitor',
      '{}',
    );

    expect(callbacks.onFunctionCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-split-second',
        inputItemId: 'input-split',
        callId: 'call-split-monitor',
        name: 'create_proactive_monitor',
      }),
    );
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-split-monitor' },
        '{"status":"running"}',
      ),
    ).toBe(true);
    responseDone(socket, 'response-split-second');
    await Promise.resolve();
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】応答分割で 1 つ目が 2 つ目に置き換えられている最中（1 つ目の完了通知のコールバック内）には、
  // プロアクティブ応答の受け付けを拒否（false）することの検証。この瞬間は「応答が無い」ように見えるが、
  // 実際は 2 つ目が実行中なので、ここで新しい応答を要求すると衝突する。2 つ目が終われば受け付けられる。
  it('blocks proactive admission while a split response is replacing the active response', async () => {
    const socket = new FakeSocket();
    const admissions: boolean[] = [];
    const callbacks = {
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn((event) => {
        if (event.responseId === 'response-split-first') {
          admissions.push(
            session.respondToProactiveEvent('A queued monitored event.'),
          );
        }
      }),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-split-admission', '先回答当前问题');
    responseCreated(socket, 'response-split-first');
    responseCreated(socket, 'response-split-second');

    expect(admissions).toEqual([false]);
    expect(sentTypes(socket)).toEqual(['session.update', 'response.create']);

    responseDone(socket, 'response-split-second');
    await Promise.resolve();
    expect(session.respondToProactiveEvent('A queued monitored event.')).toBe(
      true,
    );
    responseCreated(socket, 'response-proactive-after-split');

    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-proactive-after-split',
        authority: 'proactive',
      }),
    );
  });

  // 【補足】同じ状況（応答分割の置き換え中）で、バックエンドからの文脈追加や読み上げ依頼（speakToUser）は
  // 拒否せずキューに積み、2 つ目の応答が終わってから backend_speech 応答として送ることの検証。
  // プロアクティブ（再試行できる）とは違い、読み上げ依頼は失わずに順番待ちさせる。
  it('queues ordinary injected speech behind a provider-split response', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn((event) => {
        if (event.responseId !== 'response-split-first') return;
        expect(session.sendBackendContext('A completed backend update.')).toBe(
          true,
        );
        expect(session.speakToUser('The backend update is ready.')).toBe(true);
      }),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-split-injection', '先回答当前问题');
    responseCreated(socket, 'response-split-first');
    responseCreated(socket, 'response-split-second');

    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    responseDone(socket, 'response-split-second');
    await Promise.resolve();
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);

    responseCreated(socket, 'response-backend-speech');
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-backend-speech',
        authority: 'backend_speech',
      }),
    );
  });

  // 【補足】handoff を呼んだ応答がユーザーの割り込みでキャンセルされても、委譲した作業自体は生きていることの検証。
  // 割り込み後に受付票を返しても受け付けられる（true）が、既に次の話題に移っているので続きの response.create は送らない。
  // 委譲済みの会話は直接応答の記録に入らない（onDirectTranscript も takeTranscriptTail も空）。
  it('keeps delegated work alive when its response is interrupted', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseDone: vi.fn(),
      onDirectTranscript: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-handoff', '检查当前页面');
    responseCreated(socket, 'response-handoff');
    functionCall(
      socket,
      'response-handoff',
      'call-handoff',
      'handoff',
      JSON.stringify({ task: '检查当前页面' }),
    );

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'input-next-started',
      item_id: 'input-next',
    });
    commitFinalInput(socket, 'input-next', '谢谢');
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    responseDone(socket, 'response-handoff', 'cancelled');
    await Promise.resolve();
    responseCreated(socket, 'response-next');

    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-handoff',
        inputItemId: 'input-handoff',
        status: 'cancelled',
      }),
    );
    expect(callbacks.onDirectTranscript).not.toHaveBeenCalled();
    const responseCreatesBefore = sentTypes(socket).filter(
      (type) => type === 'response.create',
    ).length;
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-handoff' },
        '页面检查完成。',
      ),
    ).toBe(true);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(responseCreatesBefore);

    responseDone(socket, 'response-next');
    expect(session.takeTranscriptTail()).toEqual([]);
  });

  // 【補足】sendBackendContext() は [BACKEND] 付きのユーザーロールメッセージを会話に追加するだけで、
  // 応答（response.create）は要求しないことの検証。応答の実行中でもすぐに送られ、応答終了後も新しい応答は作らない。
  // バックエンドの進捗などを「黙って文脈に入れておく」ための仕組みで、毎回モデルが喋り出すのを防ぐ。
  it('keeps backend context silent while a response is active', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);

    commitFinalInput(socket, 'input-active', '你好');
    responseCreated(socket, 'response-active');
    expect(session.sendBackendContext('后台消息一')).toBe(true);
    expect(session.sendBackendContext('后台消息二')).toBe(true);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[BACKEND] 后台消息一' }],
    });
    expect(sentJson(socket, 3)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[BACKEND] 后台消息二' }],
    });

    responseDone(socket, 'response-active');
    await Promise.resolve();
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
  });

  // 【補足】speakToUser() は [SPEAK_TO_USER] 付きメッセージを追加したうえで音声付きの response.create を送り、
  // その応答は authority: 'backend_speech' になることの検証。sendBackendContext（黙って追加）との違いを並べて確認している。
  it('speaks only explicit backend speech with backend_speech authority', async () => {
    const socket = new FakeSocket();
    const callbacks = { onResponseCreated: vi.fn() };
    const session = await connect(socket, callbacks);

    expect(session.sendBackendContext('静默上下文')).toBe(true);
    expect(session.speakToUser('正在检查，请稍等。')).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'conversation.item.create',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '[SPEAK_TO_USER] 正在检查，请稍等。',
        },
      ],
    });
    expect(sentJson(socket, 3)).toMatchObject({
      type: 'response.create',
      response: { modalities: ['text', 'audio'] },
    });

    responseCreated(socket, 'response-speech');
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-speech',
        authority: 'backend_speech',
      }),
    );
  });

  // 【補足】respondToProactiveEvent() はプレフィックス無しの本文をそのまま input_text として追加し、
  // authority: 'proactive' の音声応答を要求することの検証（通知文の整形は呼び出し側で済んでいる前提）。
  it('responds to a proactive event as raw input_text with proactive authority', async () => {
    const socket = new FakeSocket();
    const callbacks = { onResponseCreated: vi.fn() };
    const session = await connect(socket, callbacks);

    const event = 'The build finished and all checks passed.';
    expect(session.respondToProactiveEvent(event)).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 1)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: event }],
    });
    expect(sentJson(socket, 2)).toMatchObject({
      type: 'response.create',
      response: { modalities: ['text', 'audio'] },
    });

    responseCreated(socket, 'response-proactive');
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-proactive',
        authority: 'proactive',
      }),
    );
  });

  // 【補足】プロアクティブ修復（proactive_repair）の一連の流れの検証。
  // 修復とは、モデルがプロアクティブ用ツールを正しく呼ばなかった場合に、許可リスト（allowlist）のツールだけを
  // 「もう一度呼び直させる」ための裏方の応答。
  // 1. requestProactiveRepair() は修復指示を追加し、テキストのみ（modalities: ['text']）の応答を要求する。
  // 2. 修復応答のテキスト・音声はユーザーに見せない（onOutputText*/onOutputAudio* が呼ばれない）。
  // 3. 修復応答内のツール呼び出しは response.done まで保留され、正常完了してから onFunctionCall に渡る
  //    （順序 ['function_call', 'response_done']）。途中で割り込まれた場合に副作用を出さないため。
  // 4. 修復は会話記録に残らない。受付票を返すと、今度は音声付きの通常の tool_continuation 応答で結果を話す。
  it('runs an allowlisted Proactive repair silently before a normal tool continuation', async () => {
    const socket = new FakeSocket();
    const terminalOrder: string[] = [];
    const callbacks = {
      onFunctionCall: vi.fn(() => terminalOrder.push('function_call')),
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(() => terminalOrder.push('response_done')),
      onOutputTextDelta: vi.fn(),
      onOutputTextDone: vi.fn(),
      onOutputAudioDelta: vi.fn(),
      onOutputAudioDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    const instruction =
      'Re-evaluate the preceding turn and call exactly one Proactive mutation tool.';
    expect(
      session.requestProactiveRepair(instruction, ['create_proactive_monitor']),
    ).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 1)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: instruction }],
    });
    expect(sentJson(socket, 2)).toMatchObject({
      type: 'response.create',
      response: { modalities: ['text'] },
    });

    responseCreated(socket, 'response-repair');
    socket.message({
      type: 'response.output_text.delta',
      response_id: 'response-repair',
      delta: 'This must stay private.',
    });
    socket.message({
      type: 'response.output_text.done',
      response_id: 'response-repair',
      text: 'This must stay private.',
    });
    socket.message({
      type: 'response.output_audio.delta',
      response_id: 'response-repair',
      delta: Buffer.from([1, 0]).toString('base64'),
    });
    socket.message({
      type: 'response.output_audio.done',
      response_id: 'response-repair',
    });
    functionCall(
      socket,
      'response-repair',
      'call-repair',
      'create_proactive_monitor',
      JSON.stringify({ title: 'Watch the build' }),
    );

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(callbacks.onOutputTextDelta).not.toHaveBeenCalled();
    expect(callbacks.onOutputTextDone).not.toHaveBeenCalled();
    expect(callbacks.onOutputAudioDelta).not.toHaveBeenCalled();
    expect(callbacks.onOutputAudioDone).not.toHaveBeenCalled();

    responseDone(socket, 'response-repair');
    expect(terminalOrder).toEqual(['function_call', 'response_done']);
    expect(callbacks.onFunctionCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-repair',
        callId: 'call-repair',
        name: 'create_proactive_monitor',
        activeTranscript: [],
      }),
    );
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-repair',
        authority: 'proactive_repair',
      }),
    );
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-repair',
        authority: 'proactive_repair',
        status: 'completed',
      }),
    );
    expect(session.takeTranscriptTail()).toEqual([]);

    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-repair' },
        JSON.stringify({ status: 'ok' }),
      ),
    ).toBe(true);
    expect(sentJson(socket, 3)['item']).toEqual({
      type: 'function_call_output',
      call_id: 'call-repair',
      output: JSON.stringify({ status: 'ok' }),
    });
    expect(sentJson(socket, 4)).toMatchObject({
      type: 'response.create',
      response: { modalities: ['text', 'audio'] },
    });

    responseCreated(socket, 'response-repair-receipt');
    socket.message({
      type: 'response.output_text.done',
      response_id: 'response-repair-receipt',
      text: 'The monitor is active.',
    });
    socket.message({
      type: 'response.output_audio.delta',
      response_id: 'response-repair-receipt',
      delta: Buffer.from([2, 0]).toString('base64'),
    });
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({ authority: 'tool_continuation' }),
    );
    expect(callbacks.onOutputTextDone).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'The monitor is active.' }),
    );
    expect(callbacks.onOutputAudioDelta).toHaveBeenCalledWith(
      expect.objectContaining({ audio: new Uint8Array([2, 0]) }),
    );
  });

  // 【補足】修復応答の後の続き（tool_continuation）応答には、通常ツール（handoff）の実行権限を与えないことの検証。
  // 修復はユーザー発話に由来しないので、その続きから作業の委譲などが起きてはならない。
  // 拒否した呼び出しにはエラー結果を返し、それ以上の続きの応答も作らない（response.create は 2 回のまま）。
  it('does not grant tool authority to a Proactive repair receipt continuation', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(true);
    responseCreated(socket, 'response-repair-capability');
    functionCall(
      socket,
      'response-repair-capability',
      'call-repair-capability',
      'create_proactive_monitor',
      JSON.stringify({ title: 'Watch the build' }),
    );
    responseDone(socket, 'response-repair-capability');
    expect(callbacks.onFunctionCall).toHaveBeenCalledOnce();
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-repair-capability' },
        JSON.stringify({ status: 'ok' }),
      ),
    ).toBe(true);

    responseCreated(socket, 'response-repair-capability-receipt');
    callbacks.onFunctionCall.mockClear();
    functionCall(
      socket,
      'response-repair-capability-receipt',
      'call-repair-receipt-handoff',
      'handoff',
      JSON.stringify({ task: 'must not run' }),
    );
    responseDone(socket, 'response-repair-capability-receipt');
    await Promise.resolve();

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    const rejection = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .find((item) => item?.['call_id'] === 'call-repair-receipt-handoff');
    expect(JSON.parse(String(rejection?.['output']))).toMatchObject({
      status: 'error',
    });
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】修復応答で実行できるのは「許可リストのツールを 1 回だけ」であることの検証。
  // 許可外のツール（handoff）と、2 回目の許可ツール呼び出しはどちらもエラー結果で拒否され、
  // 1 回目の正しい呼び出しだけが onFunctionCall に渡る。エラー結果もサイズ上限内に収まっていることを確認する。
  it('rejects unauthorized and additional Proactive repair calls without dispatching them', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(true);
    responseCreated(socket, 'response-repair-guarded');
    functionCall(
      socket,
      'response-repair-guarded',
      'call-repair-unauthorized',
      'handoff',
      JSON.stringify({ task: 'must not run' }),
    );
    functionCall(
      socket,
      'response-repair-guarded',
      'call-repair-authorized',
      'create_proactive_monitor',
      JSON.stringify({ title: 'first' }),
    );
    functionCall(
      socket,
      'response-repair-guarded',
      'call-repair-extra',
      'create_proactive_monitor',
      JSON.stringify({ title: 'second' }),
    );
    responseDone(socket, 'response-repair-guarded');

    expect(callbacks.onFunctionCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ callId: 'call-repair-authorized' }),
    );
    const repairRejections = socket.sent
      .map(sentJsonEntry)
      .map((entry) => entry['item'] as Record<string, unknown> | undefined)
      .filter(
        (item) =>
          item?.['type'] === 'function_call_output' &&
          item['call_id'] !== 'call-repair-authorized',
      );
    expect(repairRejections).toHaveLength(2);
    expect(repairRejections.map((item) => item?.['call_id'])).toEqual([
      'call-repair-unauthorized',
      'call-repair-extra',
    ]);
    for (const item of repairRejections) {
      const output = String(item?.['output']);
      expect(output.length).toBeLessThanOrEqual(
        QWEN_REALTIME_LIMITS.maxFunctionOutputChars,
      );
      expect(JSON.parse(output)).toMatchObject({ status: 'error' });
    }
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
  });

  // 【補足】修復応答の実行中にユーザーが話し始めたら、その修復は無効化され、保留中のツール呼び出しは
  // 一切実行されない（onFunctionCall も function_call_output も無い）ことの検証。
  // ユーザーの新しい発話が優先され、古い文脈に基づく監視の作成などの副作用を起こさない。
  it('invalidates an active Proactive repair before any tool side effect on new speech', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(true);
    responseCreated(socket, 'response-repair-interrupted');
    functionCall(
      socket,
      'response-repair-interrupted',
      'call-repair-interrupted',
      'create_proactive_monitor',
      JSON.stringify({ title: 'stale' }),
    );
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-interrupts-repair',
      item_id: 'input-after-repair',
    });
    responseDone(socket, 'response-repair-interrupted', 'cancelled');

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(
      socket.sent
        .map(sentJsonEntry)
        .filter(
          (entry) =>
            (entry['item'] as Record<string, unknown> | undefined)?.['type'] ===
            'function_call_output',
        ),
    ).toEqual([]);
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        authority: 'proactive_repair',
        status: 'cancelled',
        cancellationReason: 'user_interrupted',
      }),
    );
  });

  // 【補足】修復応答が failed で終わった場合も、保留していたツール呼び出しは実行せず、
  // 非致命エラーとして通知することの検証。後から受付票を返しても受け付けない。
  it('does not dispatch a Proactive repair tool from a failed response', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onError: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(true);
    responseCreated(socket, 'response-repair-failed');
    functionCall(
      socket,
      'response-repair-failed',
      'call-repair-failed',
      'create_proactive_monitor',
      JSON.stringify({ title: 'stale' }),
    );
    responseDone(socket, 'response-repair-failed', 'failed');

    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'response_failed', fatal: false }),
    );
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-repair-failed' },
        '{}',
      ),
    ).toBe(false);
  });

  // 【補足】修復を要求した直後（response.created 前）にユーザーが話し始めた場合、クライアントは response.cancel を送り、
  // 後から届いた修復応答やその中のツール呼び出しを一切処理しないことの検証。
  // onResponseCreated は呼ばず、onResponseDone で user_interrupted によるキャンセルとして通知する。
  it('cancels a pending Proactive repair before response.created on new speech', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    expect(
      session.requestProactiveRepair('Call one allowed tool only.', [
        'create_proactive_monitor',
      ]),
    ).toBe(true);
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-before-repair-created',
      item_id: 'input-before-repair-created',
    });
    responseCreated(socket, 'response-repair-cancelled');
    functionCall(
      socket,
      'response-repair-cancelled',
      'call-repair-cancelled',
      'create_proactive_monitor',
      JSON.stringify({ title: 'stale' }),
    );
    responseDone(socket, 'response-repair-cancelled', 'cancelled');

    expect(sentTypes(socket)).toContain('response.cancel');
    expect(callbacks.onResponseCreated).not.toHaveBeenCalled();
    expect(callbacks.onFunctionCall).not.toHaveBeenCalled();
    expect(callbacks.onResponseDone).toHaveBeenCalledWith(
      expect.objectContaining({
        authority: 'proactive_repair',
        status: 'cancelled',
        cancellationReason: 'user_interrupted',
      }),
    );
  });

  // 【補足】requestProactiveRepair() の引数検証: 空の指示・空の許可リスト・宣言されていないツール名は RangeError。
  // 呼び出し側のバグなので例外で知らせ、何も送らない（送信は初期設定のみ）。
  it('validates Proactive repair instructions and tool allowlists', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);

    expect(() => session.requestProactiveRepair('', ['appshot'])).toThrow(
      RangeError,
    );
    expect(() => session.requestProactiveRepair('repair', [])).toThrow(
      RangeError,
    );
    expect(() =>
      session.requestProactiveRepair('repair', ['missing_tool']),
    ).toThrow(RangeError);
    expect(sentTypes(socket)).toEqual(['session.update']);
  });

  // 【補足】非 direct 応答（ここではプロアクティブ）の response.create に対して、一定時間内に response.created が
  // 返らない場合のタイムアウト（見張り役 = watchdog）の検証。
  // vi.useFakeTimers() で偽のタイマーに切り替え、advanceTimersByTimeAsync で時間を進めて待たずにテストしている。
  // タイムアウト時は、まず ID 未確定の応答（unacknowledged-…）を failed として onResponseDone で通知し
  // （上位が「応答待ち」状態を必ず解除できるように）、その後 response_created_timeout の致命エラーで通話を閉じる。
  it('fails an unacknowledged non-direct response.create through a bounded terminal callback', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const callbacks = {
        onResponseDone: vi.fn(),
        onError: vi.fn(),
      } satisfies QwenRealtimeCallbacks;
      const session = await connect(socket, callbacks, {
        responseCreatedTimeoutMs: 25,
      });

      expect(session.respondToProactiveEvent('A queued event.')).toBe(true);
      await vi.advanceTimersByTimeAsync(25);

      expect(callbacks.onResponseDone).toHaveBeenCalledWith(
        expect.objectContaining({
          responseId: expect.stringMatching(/^unacknowledged-/),
          authority: 'proactive',
          status: 'failed',
        }),
      );
      expect(callbacks.onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'response_created_timeout',
          kind: 'transient',
          fatal: true,
        }),
      );
      await expect(session.closed).resolves.toMatchObject({ reason: 'error' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】非 direct 応答が response.created までは来たが response.done が来ない場合のタイムアウトの検証。
  // response.cancel を送ったうえで failed として完了通知し、response_done_timeout の致命エラーで通話を閉じる。
  // プロバイダーが応答の途中で固まったときに、通話が永遠に「応答中」で止まるのを防ぐ。
  it('fails a non-direct response that never reaches response.done', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const callbacks = {
        onResponseDone: vi.fn(),
        onError: vi.fn(),
      } satisfies QwenRealtimeCallbacks;
      const session = await connect(socket, callbacks, {
        responseCreatedTimeoutMs: 100,
        responseDoneTimeoutMs: 25,
      });

      expect(session.respondToProactiveEvent('A queued event.')).toBe(true);
      responseCreated(socket, 'response-proactive-stalled');
      await vi.advanceTimersByTimeAsync(25);

      expect(sentTypes(socket)).toContain('response.cancel');
      expect(callbacks.onResponseDone).toHaveBeenCalledWith(
        expect.objectContaining({
          responseId: 'response-proactive-stalled',
          authority: 'proactive',
          status: 'failed',
        }),
      );
      expect(callbacks.onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'response_done_timeout',
          kind: 'transient',
          fatal: true,
        }),
      );
      await expect(session.closed).resolves.toMatchObject({ reason: 'error' });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】タイムアウト監視は非 direct 応答だけに適用され、ユーザーの直接発話への応答には適用しないことの検証。
  // タイムアウトを 1ms にして 100ms 進めても、direct 応答は完了・エラー扱いにならない。
  // 長い回答を話している最中に誤って通話を切らないため。
  it('does not apply non-direct response watchdogs to direct speech', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const callbacks = {
        onResponseDone: vi.fn(),
        onError: vi.fn(),
      } satisfies QwenRealtimeCallbacks;
      const session = await connect(socket, callbacks, {
        responseCreatedTimeoutMs: 1,
        responseDoneTimeoutMs: 1,
      });

      commitFinalInput(socket, 'input-direct-watchdog', '正常语音');
      responseCreated(socket, 'response-direct-watchdog');
      await vi.advanceTimersByTimeAsync(100);

      expect(callbacks.onResponseDone).not.toHaveBeenCalled();
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(socket.OPEN);
      session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ユーザーとの直接のやり取り中は、プロアクティブ応答の要求を false で拒否することの検証（何も送らない）。
  // 拒否された呼び出し側（プロアクティブ通知の配送処理）は後で再試行する前提で、
  // 応答が終わってから再度要求すれば受け付けられ、authority: 'proactive' で応答が作られる。
  it('rejects a proactive response while direct work is active so the caller can retry', async () => {
    const socket = new FakeSocket();
    const callbacks = { onResponseCreated: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-foreground', '先回答当前问题');
    responseCreated(socket, 'response-foreground');
    const event = 'A monitored task now needs attention.';
    expect(session.respondToProactiveEvent(event)).toBe(false);

    expect(sentTypes(socket)).toEqual(['session.update', 'response.create']);

    responseDone(socket, 'response-foreground');
    await Promise.resolve();
    expect(session.respondToProactiveEvent(event)).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: event }],
    });

    responseCreated(socket, 'response-proactive-after-foreground');
    expect(callbacks.onResponseCreated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-proactive-after-foreground',
        authority: 'proactive',
      }),
    );
  });

  // 【補足】応答の実行中に積まれた読み上げ依頼（speakToUser）は、ユーザーが話し始めた時点で
  // [MERGE_WITH_USER] 付きのメッセージとして会話に追加され、独立した読み上げ応答は作らないことの検証。
  // ユーザーの新しい質問への回答の中で、それらの内容を自然に織り交ぜて伝えさせる（instructions.ts の規則に対応）。
  // そのため現在の応答終了後に response.create は増えず、新しい発話の確定時に 1 回だけ送られる。
  it('merges queued backend speech when the user starts speaking', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);

    commitFinalInput(socket, 'input-active', '你好');
    responseCreated(socket, 'response-active');
    expect(session.speakToUser('旧进度一')).toBe(true);
    expect(session.speakToUser('旧进度二')).toBe(true);
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-new',
      item_id: 'input-new',
    });
    const mergedItems = socket.sent
      .map(sentJsonEntry)
      .filter((entry) => entry['type'] === 'conversation.item.create')
      .map((entry) => entry['item']);
    expect(mergedItems).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[MERGE_WITH_USER] 旧进度一' }],
      },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[MERGE_WITH_USER] 旧进度二' }],
      },
    ]);
    responseDone(socket, 'response-active');
    await Promise.resolve();

    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);

    commitFinalInput(socket, 'input-new', '新问题');
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(2);
  });

  // 【補足】ユーザーが話していない状態で複数の読み上げ依頼が積まれた場合は、結合せずに 1 件ずつ順番に
  // [SPEAK_TO_USER] メッセージ + response.create として送ることの検証。
  // 実行中の応答がある間は何も送らず（会話アイテム 0 件）、応答が終わるたびに次の 1 件を処理する。
  it('serializes multiple explicit speech requests without combining them', async () => {
    const socket = new FakeSocket();
    const session = await connect(socket);

    commitFinalInput(socket, 'input-active', '你好');
    responseCreated(socket, 'response-active');
    expect(session.speakToUser('第一条')).toBe(true);
    expect(session.speakToUser('第二条')).toBe(true);
    expect(
      sentTypes(socket).filter((type) => type === 'conversation.item.create'),
    ).toHaveLength(0);

    responseDone(socket, 'response-active');
    await Promise.resolve();
    responseCreated(socket, 'response-first-speech');
    responseDone(socket, 'response-first-speech');
    await Promise.resolve();

    const speechItems = socket.sent
      .map(sentJsonEntry)
      .filter((entry) => entry['type'] === 'conversation.item.create')
      .map((entry) => entry['item']);
    expect(speechItems).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[SPEAK_TO_USER] 第一条' }],
      },
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[SPEAK_TO_USER] 第二条' }],
      },
    ]);
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(3);
  });

  // 【補足】ユーザーが話している最中（speech_started 後、確定前）に読み上げ依頼が来た場合は、
  // すぐに [MERGE_WITH_USER] として会話に追加し、発話確定時の direct 応答 1 つにまとめることの検証。
  // 別々に応答させると、ユーザーの質問への回答と通知の読み上げが重なってしまうため。
  it('coalesces backend speech into the direct response for an open user turn', async () => {
    const socket = new FakeSocket();
    const callbacks = { onResponseCreated: vi.fn() };
    const session = await connect(socket, callbacks);

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-combined',
      item_id: 'input-combined',
    });
    expect(session.speakToUser('之前的新闻搜索完成了。')).toBe(true);
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'conversation.item.create',
    ]);

    commitFinalInput(socket, 'input-combined', '今天天气怎么样？');
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'conversation.item.create',
      'response.create',
    ]);
    expect(sentJson(socket, 1)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '[MERGE_WITH_USER] 之前的新闻搜索完成了。',
        },
      ],
    });

    responseCreated(socket, 'response-combined');
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-combined',
        inputItemId: 'input-combined',
        authority: 'direct',
      }),
    );
  });

  // 【補足】direct 応答の response.create を送った直後（まだ response.created 前）に読み上げ依頼が来た場合の検証。
  // その要求は [MERGE_WITH_USER] の追加より前に送られているので、マージ内容を含まない。そこで:
  // 1. response.created が届いたら、その応答を response.cancel で取り消す（上位には onResponseCreated を通知しない）。
  // 2. キャンセル完了後に response.create を送り直し、マージ内容を含めた新しい応答を作らせる。
  // 結果として上位から見えるのは、同じ発話（input-ack-gap）に紐づく 1 つの direct 応答だけになる。
  it('replaces an unacknowledged direct request to include a late merge', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onResponseCreated: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-ack-gap',
      item_id: 'input-ack-gap',
    });
    commitFinalInput(socket, 'input-ack-gap', '今天天气怎么样？');
    expect(session.speakToUser('之前的新闻搜索完成了。')).toBe(true);

    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
    ]);
    expect(sentJson(socket, 2)['item']).toEqual({
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: '[MERGE_WITH_USER] 之前的新闻搜索完成了。',
        },
      ],
    });

    responseCreated(socket, 'response-before-merge');
    await Promise.resolve();
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
      'response.cancel',
    ]);

    responseDone(socket, 'response-before-merge', 'cancelled');
    await Promise.resolve();
    expect(sentTypes(socket)).toEqual([
      'session.update',
      'response.create',
      'conversation.item.create',
      'response.cancel',
      'response.create',
    ]);

    responseCreated(socket, 'response-after-merge');
    responseDone(socket, 'response-after-merge');
    expect(callbacks.onResponseCreated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-after-merge',
        inputItemId: 'input-ack-gap',
        authority: 'direct',
      }),
    );
    expect(callbacks.onResponseDone).toHaveBeenLastCalledWith(
      expect.objectContaining({
        responseId: 'response-after-merge',
        inputItemId: 'input-ack-gap',
        status: 'completed',
      }),
    );
  });

  // 【補足】ツール結果を受けた続きの応答（tool continuation）が送信待ちの間は、プロアクティブ応答を拒否することの検証。
  // ユーザーが新たに話し始めて続きの応答が不要になった後も、発話の処理中なので引き続き拒否する。
  // プロアクティブ通知がユーザーとのやり取りに割り込まないようにするため（呼び出し側は後で再試行する）。
  it('rejects Proactive admission while a tool continuation is queued', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onFunctionCall: vi.fn(),
      onResponseDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-list', '列出会话');
    responseCreated(socket, 'response-list');
    functionCall(socket, 'response-list', 'call-list', 'session_list', '{}');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-list' },
        JSON.stringify({ sessions: [] }),
      ),
    ).toBe(true);
    responseDone(socket, 'response-list');

    expect(session.respondToProactiveEvent('A queued proactive event.')).toBe(
      false,
    );
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-clears-tool-continuation',
      item_id: 'input-next',
    });
    expect(session.respondToProactiveEvent('A queued proactive event.')).toBe(
      false,
    );
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);

    session.close({ discardPendingInput: true });
  });

  // 【補足】1 つ目の発話が確定した直後に 2 つ目の発話が始まり、1 つ目が置き換えられた（superseded）場合の検証。
  // - 1 つ目のために送った応答は、response.created が届いた時点で response.cancel される（上位には通知しない）。
  // - 1 つ目の入力は退役扱いとなり、後から届いた文字起こしは stale_input として無視される（エラーにしない）。
  // - 2 つ目の発話にだけ direct 応答が作られ、上位から見える応答は 1 つだけになる。
  it('retires a replaced input when another speech turn supersedes it', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onIgnoredEvent: vi.fn(),
      onResponseCreated: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-first',
      item_id: 'input-first',
    });
    socket.message({
      type: 'input_audio_buffer.committed',
      event_id: 'input-first-committed',
      item_id: 'input-first',
    });
    expect(session.speakToUser('之前的新闻搜索完成了。')).toBe(true);

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-second',
      item_id: 'input-second',
    });
    responseCreated(socket, 'response-before-second-speech');
    expect(
      sentTypes(socket).filter((type) => type === 'response.create'),
    ).toHaveLength(1);
    expect(sentTypes(socket)).toContain('response.cancel');
    responseDone(socket, 'response-before-second-speech', 'cancelled');
    await Promise.resolve();

    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'input-first-late-transcript',
      item_id: 'input-first',
      transcript: '已被第二次讲话替代的问题',
    });
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'conversation.item.input_audio_transcription.completed',
        reason: 'stale_input',
      }),
    );

    commitFinalInput(socket, 'input-second', '现在只回答这个问题');
    responseCreated(socket, 'response-second');
    responseDone(socket, 'response-second');
    session.close();

    await expect(session.closed).resolves.toEqual({ reason: 'client' });
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onResponseCreated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        responseId: 'response-second',
        inputItemId: 'input-second',
        authority: 'direct',
      }),
    );
  });

  it.each([true, false])(
    // 【補足】onInputCommitted の responsePending フラグの検証。発話確定の時点で、その発話への応答が
    // まだ作られていなければ true、既に response.created が来ていれば false になる。
    // 上位はこれで「応答待ち」かどうかを判断する。どちらの順序でも応答終了後はプロアクティブ応答を受け付けられる。
    'reports whether commit still awaits response creation (createdFirst=%s)',
    async (createdFirst) => {
      const socket = new FakeSocket();
      const callbacks = { onInputCommitted: vi.fn() };
      const session = await connect(socket, callbacks);
      socket.message({
        type: 'input_audio_buffer.speech_started',
        item_id: 'input-commit-order',
      });
      if (createdFirst) responseCreated(socket, 'response-commit-order');
      commitFinalInput(socket, 'input-commit-order', 'A real user turn.');
      expect(callbacks.onInputCommitted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          itemId: 'input-commit-order',
          responsePending: !createdFirst,
        }),
      );
      if (!createdFirst) responseCreated(socket, 'response-commit-order');
      responseDone(socket, 'response-commit-order');
      expect(session.respondToProactiveEvent('A queued event.')).toBe(true);
      session.close({ discardPendingInput: true });
    },
  );

  // 【補足】発話の確定は input_audio_buffer.committed だけでなく、音声入力を含む conversation.item.created でも起こりうる。
  // どちらが先に来ても確定は 1 回だけ（冪等: idempotent）で、後から来た committed は duplicate_event として無視されることの検証。
  // その後の文字起こしや応答も、同じ発話アイテムに正しく結び付く。
  it('accepts the provider conversation item as an idempotent input commit', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onIgnoredEvent: vi.fn(),
      onInputCommitted: vi.fn(),
      onInputTranscriptDone: vi.fn(),
      onResponseCreated: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'provider-started',
      item_id: 'input-provider',
    });
    socket.message({
      type: 'input_audio_buffer.speech_stopped',
      event_id: 'provider-stopped',
      item_id: 'input-provider',
    });
    conversationInputCreated(socket, 'input-provider');

    expect(callbacks.onInputCommitted).toHaveBeenCalledOnce();
    expect(sentTypes(socket)).toContain('response.create');

    socket.message({
      type: 'input_audio_buffer.committed',
      event_id: 'provider-late-committed',
      item_id: 'input-provider',
    });
    expect(callbacks.onInputCommitted).toHaveBeenCalledOnce();
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'input_audio_buffer.committed',
        reason: 'duplicate_event',
      }),
    );

    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'provider-transcript',
      item_id: 'input-provider',
      transcript: '真实服务端提交',
    });
    responseCreated(socket, 'response-provider');

    expect(callbacks.onInputTranscriptDone).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: 'input-provider',
        text: '真实服务端提交',
      }),
    );
    expect(callbacks.onResponseCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        responseId: 'response-provider',
        inputItemId: 'input-provider',
        authority: 'direct',
      }),
    );
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  // 【補足】読み上げ依頼の応答が始まる前にユーザーが話し始めた場合、その読み上げ応答は response.cancel で取り消し、
  // 上位には応答開始を通知しないことの検証。ユーザーの発話中に古い進捗を話し始めるのを防ぐ。
  it('cancels backend speech requested just before user speech', async () => {
    const socket = new FakeSocket();
    const callbacks = { onResponseCreated: vi.fn() };
    const session = await connect(socket, callbacks);

    expect(session.speakToUser('即将过期的进度')).toBe(true);
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-started-before-created',
      item_id: 'input-new',
    });
    responseCreated(socket, 'response-stale-speech');

    expect(sentTypes(socket)).toContain('response.cancel');
    expect(callbacks.onResponseCreated).not.toHaveBeenCalled();
  });

  // 【補足】マイク音声送信の制限の検証。
  // - 1 フレームが上限 maxInputAudioFrameBytes を超えると RangeError（呼び出し側のバグ）。
  // - WebSocket の送信待ちバッファ（bufferedAmount）が上限を超えていたら、送らずに false を返す
  //   （背圧制御: backpressure。ネットワークが詰まっているときにメモリへ音声を溜め込み続けないため）。
  // - 音声を捨てた通知 onAudioDropped は、連続して捨てても 1 回だけ（ログの洪水を防ぐ）。
  it('preserves audio backpressure and frame bounds', async () => {
    const socket = new FakeSocket();
    const onAudioDropped = vi.fn();
    const session = await connect(socket, { onAudioDropped });

    expect(() =>
      session.pushAudio(
        new Uint8Array(QWEN_REALTIME_LIMITS.maxInputAudioFrameBytes + 2),
      ),
    ).toThrow(RangeError);
    socket.bufferedAmount = QWEN_REALTIME_LIMITS.maxBufferedSocketBytes + 1;
    expect(session.pushAudio(new Uint8Array([1, 0]))).toBe(false);
    expect(session.pushAudio(new Uint8Array([1, 0]))).toBe(false);
    expect(onAudioDropped).toHaveBeenCalledTimes(1);
  });

  // 【補足】サーバーの error イベント（429 レート制限）を受けたとき、通話を閉じ、エラーを 'transient'（一時的、再試行で直りうる）に
  // 分類し、メッセージから API キーを取り除くことの検証。
  it('redacts provider credentials and classifies rate limits', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const session = await connect(socket, { onError });
    socket.message({
      type: 'error',
      error: {
        code: 'rate_limit_exceeded',
        status: 429,
        message: 'sk-test rate limit exceeded',
      },
    });

    const closed = await session.closed;
    expect(closed.reason).toBe('error');
    expect(closed.error?.kind).toBe('transient');
    expect(closed.error?.message).not.toContain('sk-test');
    expect(onError).toHaveBeenCalledOnce();
  });

  // 【補足】発話の途中で API キー無効（401）のエラーが来た場合、「発話が失われた」という二次的なエラーではなく、
  // 本来の原因である設定エラー（InvalidApiKey, configuration）を通話終了理由として報告することの検証。
  // ユーザーに本当の原因（キーの設定ミス）を伝えるため。メッセージ中のキーは [REDACTED] に置換される。
  it('does not hide a configuration error behind pending speech loss', async () => {
    const socket = new FakeSocket();
    const onError = vi.fn();
    const session = await connect(socket, { onError });
    socket.message({
      type: 'input_audio_buffer.speech_started',
      event_id: 'speech-before-auth-error',
      item_id: 'input-before-auth-error',
    });

    socket.message({
      type: 'error',
      error: {
        code: 'InvalidApiKey',
        status: 401,
        message: 'API-key sk-test is blocked.',
      },
    });

    await expect(session.closed).resolves.toMatchObject({
      reason: 'error',
      error: {
        code: 'InvalidApiKey',
        kind: 'configuration',
        status: 401,
        message: 'API-key [REDACTED] is blocked.',
      },
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'InvalidApiKey' }),
    );
  });

  // 【補足】WebSocket への切り替え（HTTP upgrade）が 401 などの HTTP エラーで拒否された場合の検証。
  // ws ライブラリはこのとき 'unexpected-response' イベントでレスポンス（ストリーム）を渡すので、
  // PassThrough（読み書きできるストリーム）に statusCode を付けて偽のレスポンスを作り、本文を流し込んでいる。
  // 本文の JSON からコード・メッセージを取り出し、キーを伏せたうえで設定エラーとして接続の Promise を reject する。
  it('preserves a bounded provider error from a rejected WebSocket upgrade', async () => {
    const socket = new FakeSocket();
    const opening = openQwenRealtimeSession(
      {
        endpoint: 'https://dashscope.example/compatible-mode/v1',
        apiKey: 'sk-test',
        model: 'qwen3.5-omni-plus-realtime',
        callEpoch: 7,
        instructions: 'test instructions',
        tools: [],
      },
      {},
      { createWebSocket: () => socket },
    );
    const response = Object.assign(new PassThrough(), { statusCode: 401 });
    socket.emit('unexpected-response', {}, response);
    response.end(
      JSON.stringify({
        code: 'InvalidApiKey',
        message: 'API-key sk-test is blocked.',
      }),
    );

    await expect(opening).rejects.toMatchObject({
      message: 'API-key [REDACTED] is blocked.',
      code: 'InvalidApiKey',
      kind: 'configuration',
      status: 401,
      fatal: true,
    });
  });

  // 【補足】エンドポイント URL に資格情報（user:pass@、api_key=、token= など）が含まれていたら例外にすることの検証。
  // URL はログに出やすいため、秘密を URL に載せる設定ミスを早期に検出する（API キーは Authorization ヘッダーで送る）。
  it('rejects realtime endpoints carrying credentials', () => {
    expect(() =>
      deriveQwenOmniRealtimeUrl(
        'https://user:pass@dashscope.example/compatible-mode/v1',
        'qwen3.5-omni-plus-realtime',
      ),
    ).toThrow('must not contain credentials');
    expect(() =>
      deriveQwenOmniRealtimeUrl(
        'https://dashscope.example/compatible-mode/v1?api_key=sk-secret',
        'qwen3.5-omni-plus-realtime',
      ),
    ).toThrow('must not contain credentials');
    expect(() =>
      deriveQwenOmniRealtimeUrl(
        'wss://dashscope.example/api-ws/v1/realtime?token=abc',
        'qwen3.5-omni-plus-realtime',
      ),
    ).toThrow('must not contain credentials');
  });

  // 【補足】応答が終わって消費済みになった発話に、遅れて文字起こしの確定が届いた場合は stale_input として無視し、
  // エラーにせず通話を続けることの検証（ASR は応答より遅れることがよくあるため）。
  it('ignores a late final transcript for an already-consumed input', async () => {
    const socket = new FakeSocket();
    const callbacks = {
      onError: vi.fn(),
      onIgnoredEvent: vi.fn(),
      onInputTranscriptDone: vi.fn(),
    } satisfies QwenRealtimeCallbacks;
    await connect(socket, callbacks);

    // The turn completes before the ASR stream delivers its final.
    // ASR ストリームが確定結果を届ける前に、ターンが完了してしまう。
    socket.message({
      type: 'input_audio_buffer.committed',
      event_id: 'late-committed',
      item_id: 'input-late',
    });
    responseCreated(socket, 'response-late');
    responseDone(socket, 'response-late');
    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'late-final',
      item_id: 'input-late',
      transcript: '迟到的转写',
    });

    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(callbacks.onInputTranscriptDone).not.toHaveBeenCalled();
    expect(callbacks.onIgnoredEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'conversation.item.input_audio_transcription.completed',
        reason: 'stale_input',
      }),
    );
    // The session survives and the next turn proceeds normally.
    // セッションは生き残り、次のターンも通常どおり進む。
    expect(socket.readyState).toBe(socket.OPEN);
    commitFinalInput(socket, 'input-next', '下一个问题');
    expect(callbacks.onInputTranscriptDone).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'input-next', text: '下一个问题' }),
    );
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  // 【補足】一方、一度も確定していない発話 ID の文字起こし確定はプロトコル違反として致命エラーにすることの検証。
  // 上の「消費済みの発話の遅延 ASR」とは区別して扱う（consumed 集合で判別している）。
  it('still fails a final transcript for a never-committed input', async () => {
    const socket = new FakeSocket();
    const callbacks = { onError: vi.fn() } satisfies QwenRealtimeCallbacks;
    const session = await connect(socket, callbacks);

    socket.message({
      type: 'conversation.item.input_audio_transcription.completed',
      event_id: 'orphan-final',
      item_id: 'input-unknown',
      transcript: '幽灵转写',
    });

    expect(callbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'unattributed_final_transcript' }),
    );
    await expect(session.closed).resolves.toMatchObject({ reason: 'error' });
  });

  // 【補足】handoff 用の文字起こし履歴の重複除去に関する検証。
  // 1 回目の handoff で渡したユーザー発言は履歴から取り除かれる（trimmed）。そのため 2 回目に同じ文面の依頼が来ても、
  // 「既に渡した古い履歴と同じ」と誤って重複除去されず、もう一度 activeTranscript として渡される。
  // 同じ作業を 2 回頼んだのに 2 回目の文脈が空になる、という不具合を防ぐ。
  it('re-captures repeated user input once handed-off entries are trimmed', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    const session = await connect(socket, callbacks);

    commitFinalInput(socket, 'input-repeat-1', '重复的任务');
    responseCreated(socket, 'response-repeat-1');
    functionCall(
      socket,
      'response-repeat-1',
      'call-repeat-1',
      'handoff',
      JSON.stringify({ task: '重复的任务' }),
    );
    expect(callbacks.onFunctionCall).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        activeTranscript: [{ role: 'user', text: '重复的任务' }],
      }),
    );
    responseDone(socket, 'response-repeat-1');
    expect(
      session.submitFunctionOutput(
        { callEpoch: 7, callId: 'call-repeat-1' },
        '完成',
      ),
    ).toBe(true);

    // Second turn: the model calls the tool before any ASR events land, and
    // the task text repeats the previous (already handed-off) user entry.
    // The consumed entries were trimmed, so the repeat is captured again
    // instead of being deduplicated against dead history.
    // 2 ターン目: ASR イベントが届く前にモデルがツールを呼び、その依頼文が前回（既に委譲済み）の
    // ユーザー発言と同じ内容になっている。消費済みの履歴は取り除かれているので、
    // 使われなくなった古い履歴と比べて重複除去されることなく、もう一度取り込まれる。
    socket.message({
      type: 'input_audio_buffer.committed',
      event_id: 'repeat-2-committed',
      item_id: 'input-repeat-2',
    });
    responseCreated(socket, 'response-repeat-2');
    functionCall(
      socket,
      'response-repeat-2',
      'call-repeat-2',
      'handoff',
      JSON.stringify({ task: '重复的任务' }),
    );
    expect(callbacks.onFunctionCall).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        activeTranscript: [{ role: 'user', text: '重复的任务' }],
      }),
    );
  });

  // 【補足】handoff 用の文字起こし履歴に上限（512 件）があることの検証。handoff が一度も呼ばれないまま
  // 長時間会話すると履歴が増え続けてメモリを圧迫するため、古いものから捨てて最新 512 件だけを保持する。
  // 最後の要素が直近のユーザー発言であることで、「古い側が捨てられた」ことを確認している。
  it('caps the retained handoff transcript instead of growing unboundedly', async () => {
    const socket = new FakeSocket();
    const callbacks = { onFunctionCall: vi.fn() };
    await connect(socket, callbacks);

    // 300 direct turns append 600 transcript entries with no handoff to
    // consume them.
    // 300 回の直接応答ターンで 600 件の文字起こしが追加され、それを消費する handoff は一度も無い。
    for (let i = 0; i < 300; i += 1) {
      commitFinalInput(socket, `input-${i}`, `问题 ${i}`);
      responseCreated(socket, `response-${i}`);
      socket.message({
        type: 'response.audio_transcript.done',
        event_id: `response-${i}-transcript`,
        response_id: `response-${i}`,
        transcript: `回答 ${i}`,
      });
      responseDone(socket, `response-${i}`);
    }

    commitFinalInput(socket, 'input-handoff', '最后的任务');
    responseCreated(socket, 'response-handoff');
    functionCall(
      socket,
      'response-handoff',
      'call-handoff',
      'handoff',
      JSON.stringify({ task: '最后的任务' }),
    );

    const event = callbacks.onFunctionCall.mock.calls[0]![0] as {
      activeTranscript: ReadonlyArray<{ role: string; text: string }>;
    };
    // 601 entries were appended; only the newest 512 are retained.
    // 601 件追加されたが、保持されるのは最新の 512 件だけ。
    expect(event.activeTranscript.length).toBe(512);
    expect(event.activeTranscript.at(-1)).toEqual({
      role: 'user',
      text: '最后的任务',
    });
  });

  // 【補足】通話終了の理由の区別の検証: こちらから close() した場合は reason: 'client'、
  // サーバー/ネットワーク側から切断された場合は reason: 'remote' で、WebSocket のクローズコード（1007 など）も保持する。
  // 上位は remote のときだけ再接続やエラー表示を行う、といった判断に使う。
  it('distinguishes client and remote closure', async () => {
    const clientSocket = new FakeSocket();
    const client = await connect(clientSocket);
    client.close();
    await expect(client.closed).resolves.toEqual({ reason: 'client' });

    const remoteSocket = new FakeSocket();
    const remote = await connect(remoteSocket);
    remoteSocket.emit('close', 1007, Buffer.from('invalid request'));
    const closed = await remote.closed;
    expect(closed.reason).toBe('remote');
    expect(closed.error?.closeCode).toBe(1007);
  });
});
