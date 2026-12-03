/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scriptable stand-in for the DashScope qwen-omni realtime endpoint that
 * `packages/qwen-live` connects to (`ws://…/api-ws/v1/realtime?model=…`).
 *
 * Wire behavior mirrors what the daemon's realtime client
 * (`packages/qwen-live/src/realtime/realtime-session.ts`) expects:
 *   - on connect the server sends `session.created`; the client answers with
 *     `session.update`, which we acknowledge with `session.updated` so the
 *     client resolves its open() promise;
 *   - every client message is recorded in `inbox` for assertions
 *     (session.update payload, input_audio_buffer.append frames,
 *     conversation.item.create context/function_call_output items,
 *     response.create, …);
 *   - the test drives the model side through the per-connection script API
 *     (`speakTranscript`, `functionCall`, `respondWithAudio`,
 *     `beginResponse`/`finishResponse`). Message shapes follow the provider
 *     events the client's `case` branches parse (see the responseCreated /
 *     functionCall / responseDone helpers in
 *     packages/qwen-live/src/realtime/realtime-session.test.ts).
 *
 * `autoAckResponses` (default on) answers client-initiated `response.create`
 * requests (speakToUser flow) with an immediate `response.created` +
 * `response.done` pair so the client's response arbitration never stalls.
 * Tests that need a response held in flight open one manually with
 * `beginResponse()` and settle it with `finishResponse()`.
 *
 * 日本語
 * `packages/qwen-live` が接続する DashScope の qwen-omni リアルタイムエンドポイント
 * （`ws://…/api-ws/v1/realtime?model=…`）の、スクリプトで操作できる代役（スタブサーバー）。
 *
 * 通信上の振る舞いは、デーモンのリアルタイムクライアント
 * （`packages/qwen-live/src/realtime/realtime-session.ts`）が期待するものに合わせている:
 *   - 接続時にサーバーが `session.created` を送り、クライアントは `session.update` で応答する。
 *     それに `session.updated` で確認応答し、クライアントの open() の Promise を解決させる。
 *   - クライアントからのメッセージはすべてアサーション用に `inbox` へ記録する
 *     （session.update のペイロード、input_audio_buffer.append のフレーム、
 *     conversation.item.create のコンテキスト / function_call_output 項目、response.create など）。
 *   - テストは接続ごとのスクリプト API（`speakTranscript`, `functionCall`, `respondWithAudio`,
 *     `beginResponse`/`finishResponse`）でモデル側を動かす。メッセージの形は、クライアントの
 *     `case` 分岐が解析するプロバイダーイベントに従う（packages/qwen-live/src/realtime/realtime-session.test.ts
 *     の responseCreated / functionCall / responseDone ヘルパーを参照）。
 *
 * `autoAckResponses`（既定で有効）は、クライアント発の `response.create` リクエスト（speakToUser の流れ）
 * に対し、即座に `response.created` と `response.done` の組を返し、クライアント側の応答の調停が
 * 止まらないようにする。応答を処理中のまま保持したいテストは、`beginResponse()` で手動で開き、
 * `finishResponse()` で確定させる。
 *
 * 【補足】このファイルの役割: qwen-live（音声対話機能）の統合テスト用フェイクサーバー。
 * 利用箇所: integration-tests/qwen-live-harness.ts、integration-tests/qwen-live-m1-call.test.ts、
 * qwen-live-m2-*.test.ts、qwen-live-m4-acp-*.test.ts など。本物の DashScope に接続せず、
 * 127.0.0.1 のランダムポートで WebSocket サーバー（ws ライブラリ）を立てる。
 */

import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

type JsonObject = Record<string, unknown>;

// 【補足】`value is JsonObject` は型ガード（type predicate）。true を返した後の分岐では TypeScript が
// value を JsonObject として扱う。Java の instanceof による型の絞り込みを関数化したものに近い。
function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】モデルが発行する関数呼び出し（Tool Calling）1 件分の台本。
export interface FakeDashScopeFunctionCall {
  name: string;
  /** Raw JSON string handed to the client as `item.arguments`. （クライアントへ `item.arguments` として渡す生の JSON 文字列。） */
  argumentsJson: string;
  callId: string;
}

// 【補足】1 本の WebSocket 接続に対する操作ハンドル。テストはこれを使って「モデル側」の振る舞いを再現する。
export interface FakeDashScopeConnection {
  readonly index: number;
  readonly socket: WebSocket;
  /** Raw upgrade-request URL (path + query). （アップグレード要求の生の URL。パスとクエリ。） */
  readonly requestUrl: string;
  /** `model` query parameter from the upgrade URL. （アップグレード URL のクエリパラメータ `model`。） */
  readonly model: string | undefined;
  /** `Authorization` header presented by the client. （クライアントが提示した `Authorization` ヘッダー。） */
  readonly authorization: string | undefined;
  /** Send one raw provider event (an `event_id` is added automatically). （生のプロバイダーイベントを 1 件送る。`event_id` は自動で付与される。） */
  send(message: JsonObject): void;
  /**
   * Simulate one finished user utterance:
   * speech_started → speech_stopped → conversation.item.created →
   * conversation.item.input_audio_transcription.completed.
   * Returns the item id.
   *
   * 日本語
   * ユーザーの発話 1 回分（話し終えたもの）を再現する:
   * speech_started → speech_stopped → conversation.item.created →
   * conversation.item.input_audio_transcription.completed（音声の文字起こし完了）。
   * 項目 ID を返す。
   */
  speakTranscript(text: string): string;
  /**
   * Simulate the model calling a tool: response.created →
   * response.output_item.done (item.type = 'function_call') → response.done.
   * Returns the response id.
   *
   * 日本語
   * モデルがツールを呼び出す様子を再現する: response.created →
   * response.output_item.done（item.type = 'function_call'）→ response.done。
   * 応答 ID を返す。
   */
  functionCall(call: FakeDashScopeFunctionCall): string;
  /** Script the next client response.create; does not simulate user input. （クライアントの次の response.create への応答を予約する。ユーザー入力は再現しない。） */
  queueFunctionCall(call: FakeDashScopeFunctionCall): void;
  /**
   * Simulate a direct spoken answer: response.created →
   * response.audio.delta (base64) → response.audio.done → response.done.
   * Returns the response id.
   *
   * 日本語
   * モデルが直接音声で答える様子を再現する: response.created →
   * response.audio.delta（base64 の音声データ）→ response.audio.done → response.done。
   * 応答 ID を返す。
   */
  respondWithAudio(pcm16: Uint8Array): string;
  /** Open a response and leave it in flight. Returns the response id. （応答を開始し、処理中のまま残す。応答 ID を返す。） */
  beginResponse(): string;
  /** Settle a response previously opened with beginResponse(). （beginResponse() で開いた応答を確定させる。） */
  finishResponse(responseId: string, status?: string): void;
}

export interface WaitForMessageOptions {
  timeoutMs?: number;
  /** Only consider inbox entries at or after this index (default 0). （inbox のこのインデックス以降だけを対象にする。既定は 0。） */
  fromIndex?: number;
  description?: string;
}

export interface FakeDashScopeServer {
  /** HTTP origin, e.g. `http://127.0.0.1:PORT` — feed to the daemon as QWEN_LIVE_REALTIME_ENDPOINT. （HTTP のオリジン。例: `http://127.0.0.1:PORT`。デーモンに QWEN_LIVE_REALTIME_ENDPOINT として渡す。） */
  url: string;
  port: number;
  connections: FakeDashScopeConnection[];
  /** Every JSON message received from every connection, in arrival order. （全接続から受信したすべての JSON メッセージ。到着順。） */
  inbox: JsonObject[];
  /** Answer client `response.create` with created+done automatically. （クライアントの `response.create` に created と done を自動で返す。） */
  autoAckResponses: boolean;
  /** Response id automatically sent for this exact inbox request. （inbox のこのリクエスト（同一オブジェクト）に対して自動送信した応答 ID。） */
  autoResponseIdFor(request: JsonObject): string | undefined;
  waitForConnection(timeoutMs?: number): Promise<FakeDashScopeConnection>;
  waitForMessage(
    predicate: (message: JsonObject) => boolean,
    opts?: WaitForMessageOptions,
  ): Promise<JsonObject>;
  close(): Promise<void>;
}

/**
 * If `message` is a `conversation.item.create` carrying a
 * `function_call_output` item, return its call id and output string.
 *
 * 日本語
 * `message` が `function_call_output` 項目を持つ `conversation.item.create` なら、その呼び出し ID と
 * 出力文字列を返す。
 * 【補足】クライアント（デーモン）がツール実行結果をモデルへ返したかをテストで検査するために使う。
 */
export function functionCallOutputOf(
  message: JsonObject,
): { callId: string; output: string } | undefined {
  if (message['type'] !== 'conversation.item.create') return undefined;
  const item = message['item'];
  if (!isRecord(item) || item['type'] !== 'function_call_output') {
    return undefined;
  }
  if (
    typeof item['call_id'] !== 'string' ||
    typeof item['output'] !== 'string'
  ) {
    return undefined;
  }
  return { callId: item['call_id'], output: item['output'] };
}

/**
 * If `message` is a `conversation.item.create` carrying a user text item
 * (the daemon's context/speech injections), return its text body.
 *
 * 日本語
 * `message` がユーザーのテキスト項目（デーモンによるコンテキスト・発話の注入）を持つ
 * `conversation.item.create` なら、その本文を返す。
 */
export function contextTextOf(message: JsonObject): string | undefined {
  if (message['type'] !== 'conversation.item.create') return undefined;
  const item = message['item'];
  if (!isRecord(item) || item['type'] !== 'message') return undefined;
  const content = item['content'];
  if (!Array.isArray(content)) return undefined;
  const first: unknown = content[0];
  if (!isRecord(first) || first['type'] !== 'input_text') return undefined;
  return typeof first['text'] === 'string' ? first['text'] : undefined;
}

// 【補足】フェイクサーバーを起動し、操作ハンドルを返す。
// 構成: HTTP サーバー（通常リクエストには 404）に WebSocketServer を相乗りさせ、アップグレード要求だけを受ける。
// EventEmitter は「接続が来た」「メッセージが来た」を待機中の Promise（waitForConnection / waitForMessage）へ
// 通知するための内部イベントバス。setMaxListeners(0) で待機者数の上限警告を無効にしている。
// listen(0) で OS に空きポートを割り当てさせ、確定後に url / port を埋める。
export async function startFakeDashScopeServer(): Promise<FakeDashScopeServer> {
  const httpServer = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  const connections: FakeDashScopeConnection[] = [];
  const inbox: JsonObject[] = [];
  // 【補足】WeakMap はキー（受信メッセージのオブジェクト）が不要になれば GC される Map。
  // 自動応答した response.create オブジェクト → 応答 ID の対応を覚え、autoResponseIdFor() で引く。
  const autoResponseIds = new WeakMap<JsonObject, string>();
  let eventSeq = 0;
  let itemSeq = 0;
  let responseSeq = 0;

  const handle: FakeDashScopeServer = {
    url: '',
    port: 0,
    connections,
    inbox,
    autoAckResponses: true,
    autoResponseIdFor: (request) => autoResponseIds.get(request),
    waitForConnection: (timeoutMs = 15_000) => {
      if (connections.length > 0) return Promise.resolve(connections[0]);
      return new Promise<FakeDashScopeConnection>((resolve, reject) => {
        const timer = setTimeout(() => {
          emitter.off('connection', onConnection);
          reject(
            new Error(
              `fake DashScope: no realtime connection within ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        const onConnection = (connection: FakeDashScopeConnection) => {
          clearTimeout(timer);
          resolve(connection);
        };
        emitter.once('connection', onConnection);
      });
    },
    // 【補足】(1) 既に inbox にある fromIndex 以降のメッセージから条件に合うものを探し、あれば即解決。
    // (2) 無ければ 'message' イベントを購読して待ち、timeoutMs 経過で直近 15 件の type を添えて reject する。
    // 解決・タイムアウトのどちらでも cleanup() でタイマーとリスナーを外し、リークを防ぐ。
    waitForMessage: (predicate, opts = {}) => {
      const fromIndex = opts.fromIndex ?? 0;
      const timeoutMs = opts.timeoutMs ?? 15_000;
      for (let i = Math.max(fromIndex, 0); i < inbox.length; i++) {
        if (predicate(inbox[i])) return Promise.resolve(inbox[i]);
      }
      return new Promise<JsonObject>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          emitter.off('message', onMessage);
        };
        const timer = setTimeout(() => {
          cleanup();
          const recent = inbox
            .slice(-15)
            .map((message) => String(message['type']))
            .join(', ');
          reject(
            new Error(
              `fake DashScope: timed out after ${timeoutMs}ms waiting for ` +
                `${opts.description ?? 'a matching client message'} ` +
                `(inbox=${inbox.length}, recent types: ${recent})`,
            ),
          );
        }, timeoutMs);
        const onMessage = (message: JsonObject) => {
          if (!predicate(message)) return;
          cleanup();
          resolve(message);
        };
        emitter.on('message', onMessage);
      });
    },
    close: () => {
      for (const connection of connections) {
        try {
          connection.socket.terminate();
        } catch {
          /* already gone */
          // 既に切断済み（何もしない）。
        }
      }
      wss.close();
      return new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
      });
    },
  };

  // 【補足】新しい WebSocket 接続ごとに、その接続専用の送信関数・台本 API（FakeDashScopeConnection）を作り、
  // 受信メッセージの処理を登録する。
  wss.on('connection', (socket: WebSocket, req) => {
    const requestUrl = req.url ?? '';
    const query = new URL(requestUrl, 'http://127.0.0.1').searchParams;
    const authorization =
      typeof req.headers['authorization'] === 'string'
        ? req.headers['authorization']
        : undefined;

    const sendJson = (body: JsonObject) => {
      if (socket.readyState !== socket.OPEN) return;
      socket.send(JSON.stringify({ event_id: `evt-${++eventSeq}`, ...body }));
    };

    const beginResponse = (): string => {
      const responseId = `resp-${++responseSeq}`;
      sendJson({
        type: 'response.created',
        response: { id: responseId, status: 'in_progress' },
      });
      return responseId;
    };
    const finishResponse = (responseId: string, status = 'completed') => {
      sendJson({
        type: 'response.done',
        response: { id: responseId, status },
      });
    };
    let queuedFunctionCall: FakeDashScopeFunctionCall | undefined;

    const connection: FakeDashScopeConnection = {
      index: connections.length,
      socket,
      requestUrl,
      model: query.get('model') ?? undefined,
      authorization,
      send: sendJson,
      speakTranscript: (text) => {
        const itemId = `item-${++itemSeq}`;
        sendJson({
          type: 'input_audio_buffer.speech_started',
          item_id: itemId,
          audio_start_ms: 0,
        });
        sendJson({
          type: 'input_audio_buffer.speech_stopped',
          item_id: itemId,
          audio_end_ms: 400,
        });
        sendJson({
          type: 'conversation.item.created',
          item: {
            id: itemId,
            type: 'message',
            role: 'user',
            content: [{ type: 'input_audio' }],
          },
        });
        sendJson({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: itemId,
          transcript: text,
        });
        return itemId;
      },
      functionCall: (call) => {
        const responseId = beginResponse();
        sendJson({
          type: 'response.output_item.done',
          response_id: responseId,
          item: {
            id: `item-${call.callId}`,
            type: 'function_call',
            name: call.name,
            call_id: call.callId,
            arguments: call.argumentsJson,
          },
        });
        finishResponse(responseId);
        return responseId;
      },
      queueFunctionCall: (call) => {
        if (queuedFunctionCall)
          throw new Error('A function call is already queued');
        queuedFunctionCall = call;
      },
      respondWithAudio: (pcm16) => {
        if (pcm16.byteLength === 0 || pcm16.byteLength % 2 !== 0) {
          throw new Error('respondWithAudio needs a non-empty PCM16 buffer');
        }
        const responseId = beginResponse();
        sendJson({
          type: 'response.audio.delta',
          response_id: responseId,
          item_id: `item-audio-${responseSeq}`,
          delta: Buffer.from(pcm16).toString('base64'),
        });
        sendJson({ type: 'response.audio.done', response_id: responseId });
        finishResponse(responseId);
        return responseId;
      },
      beginResponse,
      finishResponse,
    };
    connections.push(connection);

    socket.on('message', (data, isBinary) => {
      if (isBinary) return; // the realtime protocol is JSON-text only （リアルタイムプロトコルは JSON テキストのみ）
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      inbox.push(parsed);
      // 【補足】受信した type ごとの自動応答:
      // - session.update → session.updated を返す（クライアントの open() 完了条件）。
      // - response.create → 予約済みの関数呼び出しがあればそれを再生し、無ければ autoAckResponses 有効時に
      //   created + done を即返す。どちらでもなければ応答せず、テストが beginResponse() 等で操作する。
      if (parsed['type'] === 'session.update') {
        sendJson({ type: 'session.updated', session: { id: 'sess-1' } });
      } else if (parsed['type'] === 'response.create') {
        if (queuedFunctionCall) {
          const call = queuedFunctionCall;
          queuedFunctionCall = undefined;
          connection.functionCall(call);
        } else if (handle.autoAckResponses) {
          const responseId = beginResponse();
          autoResponseIds.set(parsed, responseId);
          finishResponse(responseId);
        }
      }
      emitter.emit('message', parsed);
    });

    // First provider event on a fresh connection; the client answers with
    // session.update.
    // 新しい接続で最初に送るプロバイダーイベント。クライアントは session.update で応答する。
    sendJson({ type: 'session.created' });
    emitter.emit('connection', connection);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = httpServer.address() as AddressInfo;
  handle.port = address.port;
  handle.url = `http://127.0.0.1:${address.port}`;
  return handle;
}
