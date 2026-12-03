/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer,
  type IncomingMessage,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: OpenAI 互換の Chat Completions API（POST .../chat/completions）を真似る
// テスト用のフェイク HTTP サーバー。本物の LLM の代わりに、テストが handler で返す応答（本文・推論・
// ツール呼び出し・エラー・切断・一時停止など）をそのまま返す。stream: true なら SSE（Server-Sent Events）
// 形式の chunk 列、そうでなければ 1 つの JSON で返す。受信したリクエストは requests に記録され、
// テストから CLI が送った内容（メッセージ・ツール定義・ヘッダー）を検査できる。
// 利用箇所: integration-tests 配下の 100 以上のテスト・ヘルパー（例: integration-tests/helpers/*-driver.ts）。
// 自身の振る舞いは integration-tests/fake-openai-server.test.ts で検証されている。

type JsonObject = Record<string, unknown>;

// 【補足】OpenAI 形式のツール呼び出し 1 件（arguments は JSON 文字列）。fakeToolCall() で簡単に作れる。
export type FakeOpenAIToolCall = {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
};

// 【補足】handler が返す「台本」。choices を省略すると、トップレベルの content / toolCalls 等から
// index 0 の choice が 1 つ作られる（responseChoices() 参照）。`?:` は省略可能なプロパティ。
export type FakeOpenAIResponse = {
  model?: string;
  content?: string;
  contentChunks?: string[];
  /**
   * Reasoning text, emitted on the wire as `reasoning_content` — the field the
   * OpenAI-compatible converter reads into a thought part. Streamed as one
   * delta per entry of `reasoningChunks`, or as a single delta otherwise, and
   * always before the content deltas of the same choice.
   *
   * 日本語
   * 推論（reasoning）テキスト。ワイヤー上では `reasoning_content` として送られる。これは OpenAI 互換
   * コンバーターが思考（thought）パートとして読み取るフィールドである。ストリーミングでは
   * `reasoningChunks` の各要素を 1 つの差分（delta）として、無ければ 1 つの差分として送り、
   * 常に同じ choice の本文の差分より前に出す。
   */
  reasoning?: string;
  reasoningChunks?: string[];
  errorContent?: string;
  // 【補足】ストリーミング時、各 choice の contentChunks の N 件目を送った直後にソケットを破棄
  // （res.destroy()）して接続断を再現する。[DONE] は送られない。
  disconnectAfterContentChunks?: number;
  /**
   * Streaming-only: pause the response once this many content deltas have been
   * written across the whole response, and resume when `holdUntil` resolves.
   * Awaiting the handler only holds a turn before the first byte; a test that
   * needs the CLI genuinely mid-stream has to stop the stream itself.
   *
   * 日本語
   * ストリーミング専用: 応答全体でこの数だけ本文の差分を書いた時点で応答を一時停止し、
   * `holdUntil` が解決したら再開する。handler の中で await しても止められるのは最初のバイトより
   * 前のターンだけなので、CLI を本当にストリームの途中で止めたいテストはストリーム自体を止める必要がある。
   */
  holdAfterChunks?: number;
  /** Pause after the tool name delta and before its arguments are sent. （ツール名の差分を送った後、引数を送る前に一時停止する。） */
  holdAfterToolStart?: boolean;
  holdUntil?: Promise<void>;
  toolCalls?: FakeOpenAIToolCall[];
  finishReason?: 'stop' | 'tool_calls' | 'length';
  choices?: FakeOpenAIChoice[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
};

export type FakeOpenAIChoice = {
  index: number;
  content?: string;
  contentChunks?: string[];
  reasoning?: string;
  reasoningChunks?: string[];
  /**
   * Streaming-only mid-stream provider error: emits one chunk carrying this
   * string as `delta.content` together with `finish_reason: 'error_finish'`,
   * then ends the stream. Mirrors gateways that report upstream failures as
   * stream content instead of an HTTP error status.
   *
   * 日本語
   * ストリーミング専用の、ストリーム途中のプロバイダーエラー: この文字列を `delta.content` に入れ、
   * `finish_reason: 'error_finish'` を付けた chunk を 1 つ送り、その後ストリームを終える。上流の失敗を
   * HTTP のエラーステータスではなくストリームの内容として報告するゲートウェイを模している。
   * 【補足】実装上は、その choice の残り（reasoning・content・tool_calls）を飛ばして次の choice へ進み、
   * 最後に通常どおり `data: [DONE]` を送る。
   */
  errorContent?: string;
  toolCalls?: FakeOpenAIToolCall[];
  finishReason?: 'stop' | 'tool_calls' | 'length';
};

// 【補足】記録される 1 リクエスト。transport は応答ソケットが閉じた時刻（performance.now()）と、
// その時点で応答を書き終えていたか（writableEnded）を記録し、CLI 側の中断（abort）タイミングを検証するのに使う。
export type FakeOpenAIRequest = {
  body: JsonObject;
  headers: IncomingHttpHeaders;
  transport: {
    closedAt?: number;
    writableEndedAtClose?: boolean;
  };
};

export type FakeOpenAIServer = {
  baseUrl: string;
  requests: FakeOpenAIRequest[];
  close: () => Promise<void>;
};

// 【補足】listenHost と baseUrlHost は「両方省略」か「両方指定」のどちらかしか許さないユニオン型
// （& で keepAlive を共通に追加）。片方だけ指定する誤用を型エラーにできる。keepAlive: false なら
// 応答に `connection: close` を付ける。
export type FakeOpenAIServerOptions = (
  | { listenHost?: undefined; baseUrlHost?: undefined }
  | { listenHost: string; baseUrlHost: string }
) & {
  keepAlive?: boolean;
};

export type FakeOpenAIHandler = (ctx: {
  body: JsonObject;
  requestIndex: number;
}) => FakeOpenAIResponse | Promise<FakeOpenAIResponse>;

// 【補足】リクエスト本文の上限（10 MiB）。超えたら 413 を返す。
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

class RequestBodyTooLargeError extends Error {
  constructor() {
    super('fake OpenAI request body too large');
  }
}

// 【補足】ツール呼び出しの台本を作るヘルパー。args をオブジェクトで受け取り JSON 文字列化する。
// id を省略すると `call_<UUID>` が既定値（既定引数の式は呼び出しごとに評価される）。
export function fakeToolCall(
  name: string,
  args: JsonObject,
  id = `call_${randomUUID()}`,
): FakeOpenAIToolCall {
  return {
    id,
    type: 'function',
    function: {
      name,
      arguments: JSON.stringify(args),
    },
  };
}

// 【補足】フェイクサーバーを起動する。処理の流れ（リクエストごと）:
// 1. POST かつパスが /chat/completions で終わらなければ 404。
// 2. 本文を読み JSON として解釈できなければ 400、大きすぎれば 413。
// 3. requests に記録してから handler を await し、stream の有無で書き出し方を切り替える。
// 4. handler が例外を投げたら、ヘッダー送信前なら 500 の JSON、送信後なら接続を破棄する。
// listen(0) で空きポートを使い、baseUrl は `http://<host>:<port>/v1` を返す（CLI の baseUrl 設定に渡す）。
export async function startFakeOpenAIServer(
  handler: FakeOpenAIHandler,
  options: FakeOpenAIServerOptions = {},
): Promise<FakeOpenAIServer> {
  const requests: FakeOpenAIRequest[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    try {
      const rawBody = await readRequestBody(req);
      const body = parseJsonBody(rawBody);
      if (!body) {
        res.writeHead(400);
        res.end('bad json');
        return;
      }

      const requestIndex = requests.length;
      const transport: FakeOpenAIRequest['transport'] = {};
      res.once('close', () => {
        transport.closedAt = performance.now();
        transport.writableEndedAtClose = res.writableEnded;
      });
      requests.push({ body, headers: req.headers, transport });

      const response = await handler({ body, requestIndex });
      if (body['stream'] === true) {
        await writeStreamed(
          res,
          getModel(body),
          response,
          options.keepAlive !== false,
        );
      } else {
        writeNonStreamed(
          res,
          getModel(body),
          response,
          options.keepAlive !== false,
        );
      }
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        res.writeHead(413);
        res.end('request body too large');
        return;
      }

      if (res.headersSent) {
        if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }

      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'fake OpenAI server handler failed',
            type: 'server_error',
          },
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, options.listenHost ?? '127.0.0.1');
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('failed to start fake OpenAI server');
  }

  let closePromise: Promise<void> | undefined;
  return {
    baseUrl: `http://${options.baseUrlHost ?? '127.0.0.1'}:${
      (address as AddressInfo).port
    }/v1`,
    requests,
    // 【補足】`??=` は「未設定なら代入」。close() を何度呼んでも同じ Promise を返し、二重 close を防ぐ。
    close: () => (closePromise ??= closeServer(server)),
  };
}

// 【補足】リクエスト本文をストリームから読み切って文字列にする。上限を超えた時点で reject し、
// 以降の data は無視する（end が来ても resolve しない）。
function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalLength = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      totalLength += chunk.length;
      if (totalLength > MAX_REQUEST_BODY_BYTES) {
        tooLarge = true;
        reject(new RequestBodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function parseJsonBody(rawBody: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getModel(body: JsonObject): string {
  return typeof body['model'] === 'string' ? body['model'] : 'fake-model';
}

// 【補足】非ストリーミング応答: chat.completion オブジェクトを 1 つの JSON で返す。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
function writeNonStreamed(
  res: ServerResponse,
  model: string,
  message: FakeOpenAIResponse,
  keepAlive: boolean,
): void {
  res.writeHead(
    200,
    keepAlive
      ? { 'content-type': 'application/json' }
      : { connection: 'close', 'content-type': 'application/json' },
  );
  res.end(
    JSON.stringify({
      id: chatCompletionId(),
      object: 'chat.completion',
      created: nowSeconds(),
      model: message.model ?? model,
      choices: responseChoices(message).map((choice) => ({
        index: choice.index,
        message: {
          role: 'assistant',
          content: choice.content ?? choice.contentChunks?.join('') ?? null,
          ...(choiceReasoning(choice)
            ? { reasoning_content: choiceReasoning(choice) }
            : {}),
          ...(choice.toolCalls ? { tool_calls: choice.toolCalls } : {}),
        },
        finish_reason: finishReason(choice),
      })),
      usage: message.usage ?? DEFAULT_USAGE,
    }),
  );
}

// 【補足】ストリーミング応答（SSE）。各 chunk を `data: <JSON>\n\n` として書き、最後に `data: [DONE]` を送る。
// choice ごとの送信順: role → （errorContent があればそれで終了）→ reasoning_content → content →
// tool_calls（名前の差分 → 引数の差分）→ finish_reason。usage は choice が 1 つならその最終 chunk に、
// 複数なら choices が空の chunk を最後に追加して載せる。
// holdAfterChunks / holdAfterToolStart / disconnectAfterContentChunks で途中停止・切断を再現できる。
async function writeStreamed(
  res: ServerResponse,
  model: string,
  message: FakeOpenAIResponse,
  keepAlive: boolean,
): Promise<void> {
  res.writeHead(200, {
    'cache-control': 'no-cache',
    connection: keepAlive ? 'keep-alive' : 'close',
    'content-type': 'text/event-stream',
  });

  const id = chatCompletionId();
  const created = nowSeconds();
  const responseModel = message.model ?? model;
  const chunk = (
    index: number,
    delta: JsonObject,
    finish_reason: string | null = null,
    usage?: FakeOpenAIResponse['usage'],
  ) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: responseModel,
    choices: [{ index, delta, finish_reason }],
    ...(usage ? { usage } : {}),
  });
  const send = (payload: unknown, callback?: () => void) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`, callback);
  };

  const holdAfterChunks = message.holdAfterChunks ?? -1;
  let contentDeltas = 0;
  const sendContent = async (choiceIndex: number, content: string) => {
    send(chunk(choiceIndex, { content }));
    contentDeltas += 1;
    if (contentDeltas === holdAfterChunks) await message.holdUntil;
  };

  const choices = responseChoices(message);
  for (const [choicePosition, choice] of choices.entries()) {
    send(chunk(choice.index, { role: 'assistant' }));
    if (choice.errorContent !== undefined) {
      send(
        chunk(choice.index, { content: choice.errorContent }, 'error_finish'),
      );
      continue;
    }
    for (const reasoning of choice.reasoningChunks ??
      (choice.reasoning ? [choice.reasoning] : [])) {
      send(chunk(choice.index, { reasoning_content: reasoning }));
    }
    for (const [contentIndex, content] of (
      choice.contentChunks ?? []
    ).entries()) {
      if (message.disconnectAfterContentChunks === contentIndex + 1) {
        send(chunk(choice.index, { content }), () => res.destroy());
        return;
      }
      await sendContent(choice.index, content);
    }
    if (!choice.contentChunks && choice.content) {
      await sendContent(choice.index, choice.content);
    }
    for (const [toolIndex, toolCall] of (choice.toolCalls ?? []).entries()) {
      send(
        chunk(choice.index, {
          tool_calls: [
            {
              index: toolIndex,
              id: toolCall.id,
              type: toolCall.type,
              function: {
                name: toolCall.function.name,
                arguments: '',
              },
            },
          ],
        }),
      );
      if (message.holdAfterToolStart) await message.holdUntil;
      if (toolCall.function.arguments) {
        send(
          chunk(choice.index, {
            tool_calls: [
              {
                index: toolIndex,
                function: {
                  arguments: toolCall.function.arguments,
                },
              },
            ],
          }),
        );
      }
    }
    send(
      chunk(
        choice.index,
        {},
        finishReason(choice),
        choices.length === 1 && choicePosition === choices.length - 1
          ? (message.usage ?? DEFAULT_USAGE)
          : undefined,
      ),
    );
  }
  if (choices.length > 1) {
    send({
      id,
      object: 'chat.completion.chunk',
      created,
      model: responseModel,
      choices: [],
      usage: message.usage ?? DEFAULT_USAGE,
    });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

// 【補足】choices が明示されていればそれを、無ければトップレベルの項目から index 0 の choice を 1 つ作る。
function responseChoices(message: FakeOpenAIResponse): FakeOpenAIChoice[] {
  return (
    message.choices ?? [
      {
        index: 0,
        content: message.content,
        contentChunks: message.contentChunks,
        reasoning: message.reasoning,
        reasoningChunks: message.reasoningChunks,
        errorContent: message.errorContent,
        toolCalls: message.toolCalls,
        finishReason: message.finishReason,
      },
    ]
  );
}

function choiceReasoning(
  choice: Pick<FakeOpenAIChoice, 'reasoning' | 'reasoningChunks'>,
): string | undefined {
  return choice.reasoningChunks?.join('') ?? choice.reasoning;
}

// 【補足】finishReason 未指定なら、ツール呼び出しがあれば 'tool_calls'、無ければ 'stop'。
// Pick<T, K> は T から K のプロパティだけを取り出した型を作るユーティリティ型。
function finishReason(
  message: Pick<FakeOpenAIChoice, 'finishReason' | 'toolCalls'>,
): string {
  return message.finishReason ?? (message.toolCalls ? 'tool_calls' : 'stop');
}

const DEFAULT_USAGE: NonNullable<FakeOpenAIResponse['usage']> = {
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0,
};

function chatCompletionId(): string {
  return `chatcmpl-${randomUUID()}`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// 【補足】server.close() は新規接続の受付を止めるだけで、keep-alive の既存接続が残っていると完了しない。
// closeAllConnections() で既存接続も強制的に閉じ、close のコールバックが確実に呼ばれるようにする。
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}
