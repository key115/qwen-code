/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

// 【補足】このファイルの役割: E2E テスト（packages/qwen/e2e/*.e2e.test.ts）用の偽 LLM サーバー。
// OpenAI 互換の /chat/completions エンドポイントをローカルに立て、テストが用意した「台本（script）」を
// リクエストの到着順に 1 ステップずつ返す。本物のモデル API を呼ばずに、CLI が
// 「どんなリクエストを送ったか」「応答をどう処理したか」を決定的（毎回同じ結果）に検証できる。
// run-qwen.ts の runQwen() が実行ごとに起動・停止する。

// 【補足】台本の 1 ステップ。kind で応答の種類が決まる判別可能ユニオン:
// reply = テキスト応答 / tool = ツール呼び出し / stream-error = ストリーム中のエラー /
// http-error = HTTP エラーステータス / disconnect = 接続を突然切る（ネットワーク障害の再現）。
export type Step =
  | { kind: 'reply'; text: string }
  | { kind: 'tool'; name: string; input: Record<string, unknown> }
  // The gateway puts its error text in the stream and ends with
  // finish_reason `error_finish`, as DashScope-compatible gateways do.
  // ゲートウェイがエラー文をストリームの中に入れ、finish_reason `error_finish` で終える形
  // （DashScope 互換ゲートウェイの挙動を再現）。
  | { kind: 'stream-error'; message: string }
  | { kind: 'http-error'; status: number }
  | { kind: 'disconnect' };

// 【補足】台本を書きやすくするための小さなファクトリー関数（例: [toolCall('Bash', {...}), reply('done')]）。
export const reply = (text: string): Step => ({ kind: 'reply', text });
export const toolCall = (
  name: string,
  input: Record<string, unknown>,
): Step => ({ kind: 'tool', name, input });

// 【補足】CLI から受け取ったリクエストのうち、テストで検査する部分だけを型にしたもの。
export interface ChatMessage {
  role: string;
  content?: unknown;
}

export interface ChatRequest {
  model?: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: Array<{ function?: { name?: string } }>;
}

export interface FakeModel {
  readonly baseUrl: string;
  readonly requests: ChatRequest[];
  /** Requests that arrived after the script ran out. （台本を使い切った後に届いたリクエストの数） */
  readonly unexpected: number;
  close(): Promise<void>;
}

/** An OpenAI-compatible chat completions server that replays `script` in request order. （`script` をリクエスト順に再生する OpenAI 互換の chat completions サーバー） */
// 【補足】手順: 127.0.0.1 の空きポート（listen(0)）で HTTP サーバーを起動し、POST …/chat/completions ごとに
// リクエスト本文を記録して台本の次のステップで応答する。台本切れなら 500 を返して unexpected を数える。
// 戻り値の baseUrl を CLI のプロバイダー設定に渡す。
export async function startFakeModel(script: Step[]): Promise<FakeModel> {
  const requests: ChatRequest[] = [];
  let next = 0;
  let unexpected = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body) as ChatRequest;
      requests.push(request);
      const step = script[next++];
      if (!step) {
        unexpected++;
        res.writeHead(500).end('fake model: script exhausted');
        return;
      }
      respond(step, request, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    // 【補足】getter にしているのは、close 前後でも常に最新の件数を読めるようにするため（値のコピーだと固定される）。
    get unexpected() {
      return unexpected;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// 【補足】ステップ 1 つ分の応答を書き出す。
// - http-error / disconnect はそのまま失敗を返す。
// - それ以外は assistant の delta（tool_calls か content）と finish_reason を作り、
//   request.stream が false なら通常の JSON 1 件、true なら SSE（Server-Sent Events）形式で
//   「delta のチャンク → finish_reason と usage のチャンク → [DONE]」の順に送る。
function respond(
  step: Step,
  request: ChatRequest,
  res: http.ServerResponse,
): void {
  if (step.kind === 'http-error') {
    res.writeHead(step.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'fake upstream error' } }));
    return;
  }
  if (step.kind === 'disconnect') {
    res.socket?.destroy();
    return;
  }

  const delta =
    step.kind === 'tool'
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: step.name,
                arguments: JSON.stringify(step.input),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: step.kind === 'reply' ? step.text : step.message,
        };
  const finishReason =
    step.kind === 'tool'
      ? 'tool_calls'
      : step.kind === 'stream-error'
        ? 'error_finish'
        : 'stop';
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const base = {
    id: 'chatcmpl-fake',
    created: 1,
    model: request.model ?? 'fake-model',
  };

  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message: delta, finish_reason: finishReason }],
        usage,
      }),
    );
    return;
  }

  const chunk = (payload: object) =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...payload })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
  res.write(
    chunk({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage,
    }),
  );
  res.end('data: [DONE]\n\n');
}

/** Text of every user message in a request, flattened. （リクエスト内の全ユーザーメッセージのテキストを 1 つに平坦化したもの） */
// 【補足】ツール実行結果（role: 'tool'）も含める。テストで「CLI がモデルに何を伝えたか」を文字列検索するのに使う。
export function userText(request: ChatRequest): string {
  return request.messages
    .filter((m) => m.role === 'user' || m.role === 'tool')
    .map((m) => contentText(m.content))
    .join('\n');
}

// 【補足】システムプロンプト部分のテキスト（例: 設定やフラグがプロンプトに反映されたかの検証用）。
export function systemText(request: ChatRequest): string {
  return request.messages
    .filter((m) => m.role === 'system')
    .map((m) => contentText(m.content))
    .join('\n');
}

// 【補足】リクエストでモデルに提示されたツール名の一覧（ツールの許可/除外フラグの検証用）。
export function toolNames(request: ChatRequest): string[] {
  return (request.tools ?? []).map((t) => t.function?.name ?? '');
}

// 【補足】OpenAI 形式の content は文字列か「パーツの配列（[{type:'text', text:…}, …]）」のどちらかなので両方に対応する。
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { text?: unknown }) =>
        typeof part.text === 'string' ? part.text : '',
      )
      .join('\n');
  }
  return '';
}
