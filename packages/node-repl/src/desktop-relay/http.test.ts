/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { formatHttpResponse, looksLikeHttp, parseHttpRequest } from './http.js';

// 【補足】このファイルの役割: http.ts（ループバックポートで受けた生のバイト列を自前で解析する最小限の HTTP/1.1 実装）の単体テスト。
// リレーは launchd から 1 接続ごとに起動されソケットを直接受け取るため、Node の http サーバーを使わず自前で解析している。
// ここでは「まだ全部届いていない」「完全」「不正」の 3 状態の判定、HTTP らしさの判定、応答の組み立てを確認する。
const request = (text: string) => Buffer.from(text, 'utf8');

describe('parseHttpRequest', () => {
  // 【補足】ヘッダーの終端（空行）が未着、または Content-Length 分の本文が未着なら incomplete を返し、続きの受信を待つこと。
  it('waits until the headers and the declared body have arrived', () => {
    expect(
      parseHttpRequest(request('POST /connect HTTP/1.1\r\nHost: x')),
    ).toEqual({ kind: 'incomplete' });
    expect(
      parseHttpRequest(
        request('POST /connect HTTP/1.1\r\nContent-Length: 4\r\n\r\n{}'),
      ),
    ).toEqual({ kind: 'incomplete' });
  });

  // 【補足】完全なリクエストからメソッド・パス・本文を取り出し、ヘッダー名は小文字に正規化すること（HTTP ヘッダー名は大文字小文字を区別しない）。
  it('returns the method, path, lower-cased headers and body', () => {
    const parsed = parseHttpRequest(
      request(
        'POST /connect HTTP/1.1\r\nHost: 127.0.0.1:47821\r\nOrigin: https://devbox:4170\r\nContent-Length: 2\r\n\r\n{}',
      ),
    );
    expect(parsed).toEqual({
      kind: 'complete',
      request: {
        method: 'POST',
        path: '/connect',
        headers: {
          host: '127.0.0.1:47821',
          origin: 'https://devbox:4170',
          'content-length': '2',
        },
        body: '{}',
      },
    });
  });

  // 【補足】chunked 転送（本文長が事前に分からない形式）は扱わず invalid にする。リクエスト行の形式が不正な場合も invalid。
  it('rejects chunked bodies and malformed request lines', () => {
    expect(
      parseHttpRequest(
        request('POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n'),
      ).kind,
    ).toBe('invalid');
    expect(parseHttpRequest(request('hello there\r\n\r\n')).kind).toBe(
      'invalid',
    );
  });
});

describe('looksLikeHttp', () => {
  // 【補足】受信の先頭バイトがメソッド + パス + HTTP/1.1 の形かどうかで、HTTP の接続かそれ以外かを見分けること。
  it('tells an HTTP request line from other input', () => {
    expect(looksLikeHttp(request('OPTIONS /connect HTTP/1.1'))).toBe(true);
    expect(looksLikeHttp(request('GET /status HTTP/1.1'))).toBe(true);
    expect(looksLikeHttp(request('not-http'))).toBe(false);
  });
});

describe('formatHttpResponse', () => {
  // 【補足】応答は常に connection: close（1 接続 1 リクエスト）で、Content-Length は文字数ではなく UTF-8 のバイト数
  // （'é' は 2 バイト）で計算されること。文字数で数えると本文が途中で切れてしまう。
  it('closes the connection and sizes the body in bytes', () => {
    const text = formatHttpResponse(
      200,
      { 'x-test': '1' },
      '{"a":"é"}',
    ).toString('utf8');
    expect(text.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(text).toContain('x-test: 1\r\n');
    expect(text).toContain('connection: close\r\n');
    expect(text).toContain(
      `content-length: ${Buffer.byteLength('{"a":"é"}')}\r\n`,
    );
    expect(text.endsWith('\r\n\r\n{"a":"é"}')).toBe(true);
  });
});
