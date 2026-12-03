/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomProviderConfig } from '../../../provider/impl/customProviderConfig.js';
import {
  OPENAI_CHAT_COMPLETIONS,
  OPENAI_RESPONSES,
  type ModelProtocol,
} from '../../../provider/transport/modelProtocol.js';
import { ClientError } from '../../clientError.js';
import { CustomClientImpl } from '../../customClientImpl.js';
import { INFERENCE } from '../../endpoint/endpoint.js';
import { runLogger } from '../../../utils/runLogger.js';
import { sessionIdContext } from '../../../utils/sessionIdContext.js';

// 【補足】このファイルの役割: inferenceSse.ts の streamInferenceSse()（JSON を POST して SSE ストリームを受け取る共通処理）を、
// 公開入口の CustomClientImpl（customClientImpl.ts）経由で端から端まで検証する結合寄りのテスト。
// モックではなく、127.0.0.1 の空きポートで本物の HTTP サーバー（node:http）を立て、
// 実際に届いたリクエスト（メソッド・パス・ヘッダー・ボディ）を received に記録して検証する。
// 応答内容は各テストで reply を差し替えて制御する（既定は `data: [DONE]` だけの空ストリーム）。
// 主な検証観点: プロトコル別の URL 組み立て・認証ヘッダー・SSE の解析と [DONE] での終了・
// HTTP エラー/不正 JSON の ClientError 化・中断（AbortSignal）・ストリームのアイドルタイムアウト・セッション ID ヘッダー。
// テスト名は中国語で書かれているため、各テストの直前に日本語で意味を補っている。
//
// 【補足】Received はサーバーが受け取ったリクエストの記録、Reply は応答の書き方を表す関数型。
// sse(...) は渡した文字列を `data: <frame>\n\n` 形式の SSE フレームとして順に書き出す Reply を作る。
interface Received {
  readonly method?: string;
  readonly path?: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

type Reply = (res: ServerResponse) => void;

function sse(...frames: string[]): Reply {
  return (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const frame of frames) res.write(`data: ${frame}\n\n`);
    res.end();
  };
}

let server: Server;
let origin: string;
let received: Received[];
let reply: Reply;

// 【補足】全テストで共有するテスト用 HTTP サーバーを起動する。リクエストボディを最後まで読み（data/end イベント）、
// 記録してから reply で応答する。listen(0) は OS に空きポートを割り当てさせる指定。
// afterAll では closeAllConnections() で応答途中の接続（中断テスト等で残る）も強制的に閉じてから停止する。
beforeAll(async () => {
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: text ? JSON.parse(text) : undefined,
      });
      reply(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  received = [];
  reply = sse('[DONE]');
});

// 【補足】指定した baseUrl・認証方式・プロトコルで CustomClientImpl を作るヘルパー。
// collect() は非同期イテラブル（AsyncIterable: for await で回せるストリーム）を最後まで読んで配列にする。
function client(
  baseUrl: string,
  authType: 'bearer' | 'api-key' = 'bearer',
  protocol: ModelProtocol = OPENAI_CHAT_COMPLETIONS,
  timeouts: { streamIdleTimeoutMs?: number } = {},
): CustomClientImpl {
  return new CustomClientImpl({
    customProviderConfig: new CustomProviderConfig({
      providerId: 'p',
      baseUrl,
      apiKey: 'sk-test',
      authType,
      models: [],
      protocol,
      ...timeouts,
    }),
  });
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// 【補足】describe 名の意味:「CustomProviderConfig のエンドポイントへのフィードバック」。
// テスト名の意味:「success / failure のフィードバックを受けても固定エンドポイントと認証情報は保持し、
// 失敗時だけ機微情報を伏せた（脱敏）警告を記録する」。
// カスタムプロバイダーは接続先が 1 つだけなので、失敗報告（report）を受けても別エンドポイントへの切り替え（failover）はしない。
// 警告メッセージに baseUrl 内のユーザー名・パスワード・トークンが含まれないことも、メッセージ全文の一致で担保している。
describe('CustomProviderConfig 端点反馈', () => {
  it.each(['success', 'failure'] as const)(
    '%s 反馈保留固定端点和凭证，仅失败时记录脱敏提示',
    async (outcome) => {
      const config = new CustomProviderConfig({
        providerId: 'private-provider',
        baseUrl: 'https://user:password@provider.test/v1?token=private-token',
        apiKey: 'private-key',
        authType: 'bearer',
        models: [],
        protocol: OPENAI_CHAT_COMPLETIONS,
      });
      const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      try {
        const before = await config.resolve(INFERENCE);

        expect(before?.report).toEqual(expect.any(Function));
        expect(before!.report!({ outcome })).toBeUndefined();

        expect((await config.resolve(INFERENCE))?.origin).toBe(before!.origin);
        expect(config.baseUrl).toBe(before!.origin);
        expect(config.getBearer()).toBe('private-key');
        if (outcome === 'failure') {
          expect(warn).toHaveBeenCalledExactlyOnceWith(
            '[custom-provider] Fixed endpoint request failed; only one endpoint can be configured; endpoint failover is not supported.'
          );
        } else {
          expect(warn).not.toHaveBeenCalled();
        }
      } finally {
        warn.mockRestore();
      }
    },
  );
});

describe('streamInferenceSse via CustomClientImpl', () => {
  // 【補足】テスト名の意味:「セッションヘッダーはリクエストをまたいで安定し、並行するセッション同士は分離され、
  // セッションの無いリクエストは前回の ID を借用しない」。
  // sessionIdContext は AsyncLocalStorage（非同期の呼び出し連鎖に値を暗黙に引き継ぐ仕組み。Java の ThreadLocal に近い）で、
  // run(id, fn) の内側で送ったリクエストには session-id ヘッダーが付く。
  // 2 セッションを Promise.all で並行に 2 回ずつ送り、各リクエストのヘッダーが自分のセッション ID（model に入れた目印）と
  // 一致することで混線していないことを確認する。最後に run の外から送ると、ヘッダーが付かないことを確認する。
  it.each(['chatCompletions', 'responses', 'messages'] as const)(
    '%s：会话头跨请求稳定，并发会话隔离，无会话请求不借用上次身份',
    async (protocol) => {
      const api = client(`${origin}/v1`).api.inference;
      const send = (marker: string) => {
        switch (protocol) {
          case 'chatCompletions':
            return collect(api.chatCompletions.stream({
              model: marker, messages: [], stream: true,
            }));
          case 'responses':
            return collect(api.responses.stream({
              model: marker, input: 'hi', stream: true,
            }));
          default:
            return collect(api.messages.stream({
              model: marker, messages: [], max_tokens: 16, stream: true,
            }));
        }
      };
      await Promise.all(['session-a', 'session-b'].map((sessionId) =>
        sessionIdContext.run(sessionId, async () => {
          await send(sessionId);
          await send(sessionId);
        }),
      ));
      for (const request of received) {
        expect(request.headers['session-id']).toBe(
          (request.body as { model: string }).model,
        );
      }
      await send('without-session');
      expect(received.at(-1)!.headers['session-id']).toBeUndefined();
    },
  );

  // 【補足】テスト名の意味:「Chat Completions: /chat/completions を連結し、JSON/SSE のヘッダーと Bearer を付け、
  // [DONE] まで解析する」。空フレームは読み飛ばし、[DONE] 以降に届いたフレーム（late）は無視されることも確認する。
  // 認証方式 bearer では Authorization ヘッダーのみ付き、x-api-key は付かない。
  it('Chat Completions：拼 /chat/completions，带 JSON/SSE 标头与 Bearer，解析到 [DONE] 为止', async () => {
    reply = sse('{"id":"a"}', '', '{"id":"b"}', '[DONE]', '{"id":"late"}');
    const body = {
      model: 'gpt-4o',
      messages: [{ role: 'user' as const, content: 'hi' }],
      stream: true as const,
    };

    const events = await collect(
      client(`${origin}/v1`).api.inference.chatCompletions.stream(body),
    );

    expect(events).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(received).toHaveLength(1);
    const [request] = received;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/v1/chat/completions');
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers['accept']).toBe('text/event-stream');
    expect(request.headers['authorization']).toBe('Bearer sk-test');
    expect(request.headers['x-api-key']).toBeUndefined();
    expect(request.body).toEqual(body);
  });

  // 【補足】テスト名の意味:「baseUrl が既に完全なパス（/chat/completions）で終わっていればそのまま使う」（二重連結しない）。
  it('baseUrl 已以完整路径结尾时直接使用', async () => {
    await collect(
      client(`${origin}/v1/chat/completions`).api.inference.chatCompletions.stream(
        { model: 'm', messages: [], stream: true },
      ),
    );
    expect(received[0].path).toBe('/v1/chat/completions');
  });

  // 【補足】Responses API の URL 組み立て規則を [baseUrl のパス部分, 実際に要求されるパス] の組で網羅する。
  // 規則: パスが /responses で終わればそのまま、/v1 で終われば /responses を足す、それ以外は /v1/responses を足す。
  // 末尾スラッシュは除去し、クエリ文字列（?route=test）は保持する。/v2 は「/v1」ではないので /v2/v1/responses になる。
  it.each([
    ['', '/v1/responses'],
    ['/', '/v1/responses'],
    ['?route=test', '/v1/responses?route=test'],
    ['/v1', '/v1/responses'],
    ['/v1/', '/v1/responses'],
    ['/v1/responses', '/v1/responses'],
    ['/v1/responses/', '/v1/responses'],
    ['/gateway/v1', '/gateway/v1/responses'],
    ['/v2', '/v2/v1/responses'],
    // 未写到 /responses 的 Codex 前缀不特判，仍补 /v1
    // /responses まで書かれていない Codex 用の接頭辞は特別扱いせず、通常どおり /v1 を補う
    ['/backend-api/codex', '/backend-api/codex/v1/responses'],
    ['/backend-api/codex/', '/backend-api/codex/v1/responses'],
    ['/backend-api/codex/responses', '/backend-api/codex/responses'],
    ['/backend-api/codex/responses/', '/backend-api/codex/responses'],
    [
      '/backend-api/codex/responses?route=test',
      '/backend-api/codex/responses?route=test',
    ],
  ])('Responses：baseUrl %s 请求 %s', async (basePath, expectedPath) => {
    const body = { model: 'm', input: 'hi', stream: true as const };

    await collect(
      client(`${origin}${basePath}`, 'bearer', OPENAI_RESPONSES)
        .api.inference.responses.stream(body),
    );

    expect(received.map((request) => request.path)).toEqual([expectedPath]);
  });

  // 【補足】テスト名の意味:「Messages（Anthropic 形式）: baseUrl に /v1 があってもなくても /v1/messages に届き、
  // anthropic-version と x-api-key ヘッダーが付く」。認証方式 api-key では Authorization ヘッダーは付かない。
  it('Messages：baseUrl 带不带 /v1 都落到 /v1/messages，带 anthropic-version 与 x-api-key', async () => {
    const body = {
      model: 'claude',
      max_tokens: 16,
      messages: [{ role: 'user' as const, content: 'hi' }],
      stream: true as const,
    };
    await collect(
      client(origin, 'api-key').api.inference.messages.stream(body),
    );
    await collect(
      client(`${origin}/v1`, 'api-key').api.inference.messages.stream(body),
    );

    expect(received.map((r) => r.path)).toEqual([
      '/v1/messages',
      '/v1/messages',
    ]);
    expect(received[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(received[0].headers['x-api-key']).toBe('sk-test');
    expect(received[0].headers['authorization']).toBeUndefined();
  });

  // 【補足】テスト名の意味:「2xx 以外なら ClientError を投げ、ステータスコードと応答本文の全文を持たせる」。
  // 上位のリトライ判定やエラー表示が statusCode / responseBody を使うため、それらが欠けないことを確認する。
  // `.catch((e) => e)` は reject された値を戻り値として受け取り、後で型や中身を検証するための書き方。
  it('非 2xx 抛 ClientError，携带状态码与完整响应体', async () => {
    reply = (res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"bad key"}');
    };

    const error = await collect(
      client(`${origin}/v1`).api.inference.chatCompletions.stream({
        model: 'm',
        messages: [],
        stream: true,
      }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({
      operation: 'inference.chatCompletions.stream',
      statusCode: 401,
      responseBody: '{"error":"bad key"}',
    });
    expect((error as Error).message).toContain('HTTP 401');
  });

  // 【補足】テスト名の意味:「SSE フレームが JSON でなければ ClientError を投げる」（操作名入りのメッセージ）。
  it('SSE 帧不是 JSON 时抛 ClientError', async () => {
    reply = sse('not json');

    await expect(
      collect(
        client(`${origin}/v1`).api.inference.responses.stream({
          model: 'm',
          input: 'hi',
          stream: true,
        }),
      ),
    ).rejects.toThrow('inference.responses.stream: invalid SSE event');
  });

  // 【補足】テスト名の意味:「signal が既に中断済みならリクエストを送らない」。サーバーに 1 件も届かないことで確認する。
  it('signal 已中止时不发请求', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      collect(
        client(`${origin}/v1`).api.inference.chatCompletions.stream(
          { model: 'm', messages: [], stream: true },
          { signal: controller.signal },
        ),
      ),
    ).rejects.toThrow();
    expect(received).toHaveLength(0);
  });

  // 【補足】テスト名の意味:「ストリーミング中に中断するとイテレーションを終えて例外を投げる」。
  // ユーザーが Esc 等で生成を止めたときに、届かない続きを待ち続けず即座に抜けられることの確認。
  // 1 件目のイベントを受け取った時点で abort() し、それ以上イベントが来ずにエラーで終わることを見る。
  it('流式过程中中止会结束迭代并抛错', async () => {
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"a"}\n\n');
      // 保持连接不结束，等待客户端中止。
      // 接続を終わらせずに保ち、クライアント側の中断を待つ。
    };
    const controller = new AbortController();
    const stream = client(`${origin}/v1`).api.inference.chatCompletions.stream(
      { model: 'm', messages: [], stream: true },
      { signal: controller.signal },
    );

    const events: unknown[] = [];
    const error = await (async () => {
      for await (const event of stream) {
        events.push(event);
        controller.abort();
      }
    })().catch((e: unknown) => e);

    expect(events).toEqual([{ id: 'a' }]);
    expect(error).toBeDefined();
  });

  // 【補足】ストリームのアイドルタイムアウト（イベントが一定時間届かなければ打ち切る）を 50ms に設定したストリームを作る。
  // 応答が途中で止まったまま接続だけ生きている「ハング」状態から抜け出すための仕組み。
  const idleLimitedStream = () =>
    client(`${origin}/v1`, 'bearer', OPENAI_CHAT_COMPLETIONS, {
      streamIdleTimeoutMs: 50,
    }).api.inference.chatCompletions.stream({
      model: 'm',
      messages: [],
      stream: true,
    });

  // 【補足】テスト名の意味:「設定したストリームのアイドルタイムアウトは、最初のイベントの後から有効になる」。
  // 1 件受け取った後に沈黙すると 'idle timeout' を含むエラーで終わる。
  it('配置的流空闲超时在首个事件之后生效', async () => {
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"a"}\n\n');
      // 首个事件之后保持静默，等待客户端按空闲超时结束。
      // 最初のイベントの後は沈黙を続け、クライアントがアイドルタイムアウトで終了するのを待つ。
    };

    const events: unknown[] = [];
    const error = await (async () => {
      for await (const event of idleLimitedStream()) events.push(event);
    })().catch((e: unknown) => e);

    expect(events).toEqual([{ id: 'a' }]);
    expect((error as Error).message).toContain('idle timeout');
  });

  // 【補足】テスト名の意味:「最初のイベントより前の沈黙やハートビート（`: keep-alive` というコメント行）では
  // アイドルタイムアウトは発動しない」。モデルが考え中で最初のトークンまで時間がかかる場合（150ms > 50ms）でも
  // 誤って打ち切らないことの確認。
  it('首个事件之前的静默和心跳不触发流空闲超时', async () => {
    reply = (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keep-alive\n\n');
      setTimeout(() => res.end('data: {"id":"a"}\n\ndata: [DONE]\n\n'), 150);
    };

    const events = await collect(idleLimitedStream());

    expect(events).toEqual([{ id: 'a' }]);
  });
});
