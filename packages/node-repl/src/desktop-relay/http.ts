/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Just enough HTTP/1.1 for one request per connection. Under launchd's inetd
 * mode every accepted connection is a fresh process whose stdin and stdout are
 * the socket, so there is no server object to hand requests to; the agent reads
 * one request, writes one response with `Connection: close`, and moves on.
 *
 * 日本語
 * 1 接続につき 1 リクエストを処理するのに必要な最小限の HTTP/1.1 実装。launchd の inetd モード
 * では、受け付けた接続ごとに新しいプロセスが起動され、その stdin と stdout がソケットそのもの
 * になる。そのためリクエストを渡す先のサーバーオブジェクトが存在せず、エージェントは
 * リクエストを 1 つ読み、`Connection: close` 付きのレスポンスを 1 つ書いて終わる。
 *
 * 【補足】このファイルの役割: agent.ts の serveConnection() が使う HTTP リクエストのパーサ
 * （parseHttpRequest）とレスポンスの組み立て（formatHttpResponse）。Node の http モジュールは
 * net.Server を前提とするため、fd 0 のソケット 1 本だけを扱うこの用途では自前実装している【推測】。
 * chunked 転送や keep-alive はサポートしない。
 */

export interface HttpRequest {
  method: string;
  path: string;
  /** Lower-cased header names. （ヘッダー名は小文字化済み） */
  headers: Record<string, string>;
  body: string;
}

// 【補足】パース結果のユニオン型。'incomplete' はまだ受信途中（さらにデータを待つ）、
// 'complete' は完成したリクエスト、'invalid' は 400 で拒否すべき入力を表す。
export type ParseResult =
  | { kind: 'incomplete' }
  | { kind: 'complete'; request: HttpRequest }
  | { kind: 'invalid'; reason: string };

// 【補足】リクエスト全体（ヘッダー＋ボディ）の上限 64KiB。/connect の JSON ボディには十分な大きさ。
const MAX_REQUEST_BYTES = 64 * 1024;
const REQUEST_LINE = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/;

/** Rejects non-HTTP input once enough request-line bytes have arrived. （リクエスト行の先頭が十分届いた時点で、HTTP でない入力を弾く） */
// 【補足】先頭 8 バイトが「大文字 3〜7 文字のメソッド名 + 空白」かどうかだけを見る簡易判定。
export function looksLikeHttp(prefix: Buffer): boolean {
  return /^[A-Z]{3,7} /.test(prefix.subarray(0, 8).toString('latin1'));
}

// 【補足】受信済みバッファ全体を毎回パースし直す。手順:
// 1. サイズ上限チェック → 2. ヘッダー終端（空行 \r\n\r\n）を探す（無ければ incomplete）
// 3. リクエスト行とヘッダーを解析 → 4. Transfer-Encoding があれば拒否（chunked 非対応）
// 5. Content-Length 分のボディが揃っていれば complete を返す。
export function parseHttpRequest(buffer: Buffer): ParseResult {
  if (buffer.length > MAX_REQUEST_BYTES) {
    return { kind: 'invalid', reason: 'request too large' };
  }
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd < 0) return { kind: 'incomplete' };
  const lines = buffer.subarray(0, headerEnd).toString('latin1').split('\r\n');
  const match = REQUEST_LINE.exec(lines[0] ?? '');
  if (!match) return { kind: 'invalid', reason: 'malformed request line' };
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) return { kind: 'invalid', reason: 'malformed header' };
    headers[line.slice(0, colon).trim().toLowerCase()] = line
      .slice(colon + 1)
      .trim();
  }
  if (headers['transfer-encoding'] !== undefined) {
    return { kind: 'invalid', reason: 'chunked bodies are not supported' };
  }
  const declared = headers['content-length'];
  const length = declared === undefined ? 0 : Number(declared);
  if (!Number.isInteger(length) || length < 0) {
    return { kind: 'invalid', reason: 'bad content-length' };
  }
  const bodyStart = headerEnd + 4;
  if (buffer.length < bodyStart + length) return { kind: 'incomplete' };
  return {
    kind: 'complete',
    request: {
      method: match[1] ?? '',
      path: match[2] ?? '',
      headers,
      body: buffer.subarray(bodyStart, bodyStart + length).toString('utf8'),
    },
  };
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  202: 'Accepted',
  204: 'No Content',
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  421: 'Misdirected Request',
  500: 'Internal Server Error',
};

// 【補足】レスポンスを Buffer として組み立てる。content-length / cache-control: no-store /
// connection: close は常に付与（呼び出し側のヘッダーより後に展開されるので上書きされる）。
export function formatHttpResponse(
  status: number,
  headers: Record<string, string>,
  body = '',
): Buffer {
  const payload = Buffer.from(body, 'utf8');
  const all: Record<string, string> = {
    ...headers,
    'content-length': String(payload.length),
    'cache-control': 'no-store',
    connection: 'close',
  };
  const lines = [`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Status'}`];
  for (const [name, value] of Object.entries(all)) {
    lines.push(`${name}: ${value}`);
  }
  return Buffer.concat([
    Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'),
    payload,
  ]);
}
