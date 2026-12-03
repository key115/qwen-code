/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: self-origin.ts の installRemoteSelfOriginMiddleware() を検証する。
// このミドルウェアは、非ループバック（例: 0.0.0.0）で公開した daemon に対し、Web Shell 自身からの
// 同一オリジンリクエストだけ `Origin` ヘッダーを外して、後段の denyBrowserOriginCors（auth.ts:
// Origin 付きリクエストを 403 で拒否する「オリジンの壁」）を通過させる。
// テストでは本番（server.ts / run-qwen-serve.ts / managed-web-serve.ts）と同じ順序で
// 「self-origin ミドルウェア → denyBrowserOriginCors → bearerAuth → ルート」を組み立て、
// ステータスコードで結果を判定する: 204/200 = 通過、401 = Origin は外れたが Bearer 認証で拒否、
// 403 = Origin が残りオリジンの壁で拒否。
// supertest は Express アプリにメモリ上で HTTP リクエストを送るテスト用ライブラリ。
import express from 'express';
import request from 'supertest';
import { createServer } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
} from 'node:https';
import type { Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { installRemoteSelfOriginMiddleware } from './self-origin.js';
import { bearerAuth, denyBrowserOriginCors } from '../auth.js';
import { tagListener } from '../local-control/listener-identity.js';

describe('remote same-origin authentication', () => {
  // 【補足】本番と同じ順序でミドルウェアを組んだテスト用アプリを作る。bind は daemon の待ち受けアドレス、
  // token は Bearer トークン（undefined ならトークン無し構成）。/probe は通過すれば 204 を返す。
  function app(bind = '0.0.0.0', token: string | undefined = 'secret') {
    const result = express();
    installRemoteSelfOriginMiddleware(result, bind, token);
    result.use(denyBrowserOriginCors);
    result.use(bearerAuth(token));
    result.post('/probe', (_req, res) => res.sendStatus(204));
    return result;
  }
  // 【補足】検証内容: Host と Origin が一致する同一オリジンリクエストでは、正しいトークンなら 204、
  // 誤り・空のトークンなら 401 になること。403 ではなく 401 になる点が、Origin が同一オリジンと
  // 認識されたうえで Bearer 認証に回されたことを示す。
  it.each([
    ['secret', 204],
    ['wrong', 401],
    ['', 401],
  ])('authenticates matching direct origin: %s', async (token, status) => {
    const response = await request(app())
      .post('/probe')
      .set('Host', '192.168.1.2:4170')
      .set('Origin', 'http://192.168.1.2:4170')
      .set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(status);
  });
  // 【補足】検証内容: Origin が 'null'・別ホスト・スキーム違い（http サーバーに https）・末尾スラッシュ付き・
  // ポート違いのいずれでも 403（オリジンの壁が維持される）こと。X-Forwarded-Proto / X-Forwarded-Host を
  // 付けても判定に使われない（転送ヘッダーで偽装できない）ことも同時に確認している。
  it.each([
    'null',
    'http://evil.test',
    'https://evil.test',
    'https://192.168.1.2:4170',
    'http://192.168.1.2:4170/',
    'http://192.168.1.2:4171',
  ])('retains origin wall for %s', async (origin) => {
    const response = await request(app())
      .post('/probe')
      .set('Host', '192.168.1.2:4170')
      .set('Origin', origin)
      .set('Authorization', 'Bearer secret')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'evil.test');
    expect(response.status).toBe(403);
  });
  // Non-canonical authorities Node's URL parser accepts: the string compare
  // matches (Host equals Origin), so only the re-parse guard rejects them.
  // '[::1' additionally exercises the catch arm — its URL never parses.
  //
  // 日本語
  // Node の URL パーサーが受け付けてしまう非正規形のオーソリティ（authority）: 文字列比較では一致する
  // （Host と Origin が等しい）ので、拒否できるのは URL として再解析して正規形か確かめるガードだけ。
  // '[::1' はさらに catch 側の分岐も通す（この URL は決して解析できない）。
  // 【補足】例: 'http://192.168.1.2.:4170' は解析後の origin で末尾ドットが消え、'u:p@…' はユーザー情報が
  // 落ちるため、`new URL(origin).origin !== origin` となり 403 になる。
  it.each(['192.168.1.2.:4170', 'u:p@192.168.1.2:4170', '[::1'])(
    'keeps the wall for the non-canonical authority %s',
    async (authority) => {
      const response = await request(app())
        .post('/probe')
        .set('Host', authority)
        .set('Origin', `http://${authority}`)
        .set('Authorization', 'Bearer secret');
      expect(response.status).toBe(403);
    },
  );
  // 【補足】検証内容: Host ヘッダーの無い HTTP/1.0 リクエストに Origin だけが付いていても、ミドルウェアが
  // 例外を出さず素通しし、後段で 403 になること。実際の HTTP サーバーをポート 0（OS 自動割り当て）で
  // 起動し、生ソケット（net.connect）でリクエストを書き込んで応答文字列を確かめる。
  it('keeps the wall for a hostless HTTP/1.0 request carrying Origin', async () => {
    const handler = express();
    installRemoteSelfOriginMiddleware(handler, '0.0.0.0', 'secret');
    handler.use(denyBrowserOriginCors);
    handler.post('/probe', (_req, res) => res.sendStatus(204));
    const server = createServer(handler);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      // supertest always sends Host, so drive the raw socket: HTTP/1.0 with
      // an Origin but no Host line must not blow up the guard's Host read.
      // supertest は常に Host を送るため、生ソケットで直接操作する: Origin はあるが Host 行の無い
      // HTTP/1.0 リクエストが、ガードの Host 読み取りを壊してはならない。
      const port = (server.address() as AddressInfo).port;
      const raw = await new Promise<string>((resolve, reject) => {
        let data = '';
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.write(
            'POST /probe HTTP/1.0\r\n' +
              'Origin: http://192.168.1.2:4170\r\n' +
              'Authorization: Bearer secret\r\n' +
              'Content-Length: 0\r\n' +
              'Connection: close\r\n\r\n',
          );
        });
        socket.on('data', (chunk) => (data += chunk));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      expect(raw).toContain('403');
    } finally {
      server.close();
    }
  });
  // 【補足】検証内容: 認証前に配信してよい Web Shell の公開資産（/assets/*, manifest, sw.js）への同一オリジン
  // GET はトークン無しでも 200 で通り、API（/capabilities）やそれらのパスへの POST は 401 になること。
  // 加えて、公開資産であっても別オリジン（evil.test）からの GET は 403 のままであることを確認する。
  it('allows public module scripts but keeps APIs and mutations authenticated', async () => {
    const result = express();
    installRemoteSelfOriginMiddleware(result, '0.0.0.0', 'secret');
    result.use(denyBrowserOriginCors);
    result.get('/assets/app.js', (_req, res) => res.sendStatus(200));
    result.get('/manifest.webmanifest', (_req, res) => res.sendStatus(200));
    result.get('/sw.js', (_req, res) => res.sendStatus(200));
    // Registered ahead of bearerAuth so the unauthenticated same-origin POST
    // row discriminates the pre-auth predicate's GET/HEAD method gate: with
    // the gate deleted the Origin is stripped and this route answers 200.
    // bearerAuth より前に登録しておくことで、認証なしの同一オリジン POST の行が、事前認証
    // 判定（isPreAuthWebShellRequest）の GET/HEAD メソッド制限を見分けられるようにする:
    // その制限が消されると Origin が外されて、このルートが 200 を返してしまう。
    result.post('/assets/app.js', (_req, res) => res.sendStatus(200));
    result.post('/sw.js', (_req, res) => res.sendStatus(200));
    result.use(bearerAuth('secret'));
    result.get('/capabilities', (_req, res) => res.sendStatus(200));
    for (const [method, path, status] of [
      ['get', '/assets/app.js', 200],
      ['get', '/manifest.webmanifest', 200],
      ['get', '/sw.js', 200],
      ['get', '/capabilities', 401],
      ['post', '/assets/app.js', 401],
      ['post', '/sw.js', 401],
    ] as const) {
      const response = await request(result)
        [method](path)
        .set('Host', '192.168.1.2:4170')
        .set('Origin', 'http://192.168.1.2:4170');
      expect(response.status).toBe(status);
    }
    expect(
      (
        await request(result)
          .get('/assets/app.js')
          .set('Host', '192.168.1.2:4170')
          .set('Origin', 'http://evil.test')
      ).status,
    ).toBe(403);
  });
  // 【補足】検証内容: トークン無し（埋め込み用途など）の構成ではミドルウェア自体が登録されず、
  // Host と Origin が一致していても Origin は残って 403 になること（認証手段が無いのに例外を作らない）。
  it('does not authorize tokenless embedded servers', async () => {
    const result = express();
    installRemoteSelfOriginMiddleware(result, '0.0.0.0', undefined);
    result.use(denyBrowserOriginCors);
    expect(
      (
        await request(result)
          .post('/probe')
          .set('Host', 'evil.test')
          .set('Origin', 'http://evil.test')
      ).status,
    ).toBe(403);
  });
  // 【補足】検証内容: ループバック（127.0.0.1）bind ではこのミドルウェアは無効で、Host/Origin が一致する
  // 任意ホスト（evil.test）を同一オリジン扱いしないこと。ループバックの許可は別の
  // installSelfOriginStripMiddleware が固定のループバックオリジンだけで行う。
  it('does not broaden loopback origins', async () => {
    expect(
      (
        await request(app('127.0.0.1'))
          .post('/probe')
          .set('Host', 'evil.test')
          .set('Origin', 'http://evil.test')
          .set('Authorization', 'Bearer secret')
      ).status,
    ).toBe(403);
  });
});

// 【補足】Host ヘッダーの正規化（小文字化・スキーム既定ポートの除去）が正しく、かつ広げすぎていないことを検証する。
describe('remote same-origin Host normalization', () => {
  function app() {
    const result = express();
    installRemoteSelfOriginMiddleware(result, '0.0.0.0', 'secret');
    result.use(denyBrowserOriginCors);
    result.use(bearerAuth('secret'));
    result.post('/probe', (_req, res) => res.sendStatus(204));
    return result;
  }
  // 【補足】検証内容: 中継（プロキシ等）が大文字小文字を保った Host を渡しても、小文字の Origin と一致と
  // みなされること。トークン有りで 204、無しで 401（403 ではない）になることで同一オリジン扱いを確認する。
  it('accepts a case-preserved Host from an intermediary', async () => {
    const authed = await request(app())
      .post('/probe')
      .set('Host', 'QwenBox.Local:4170')
      .set('Origin', 'http://qwenbox.local:4170')
      .set('Authorization', 'Bearer secret');
    expect(authed.status).toBe(204);
    const unauthed = await request(app())
      .post('/probe')
      .set('Host', 'Qwenbox.Local:4170')
      .set('Origin', 'http://qwenbox.local:4170');
    expect(unauthed.status).toBe(401);
  });
  // 【補足】検証内容: http で Host に既定ポート :80 が明示されていても、ポートを省略した Origin と一致すること。
  it('accepts an explicit default port on Host', async () => {
    const response = await request(app())
      .post('/probe')
      .set('Host', '192.168.1.2:80')
      .set('Origin', 'http://192.168.1.2')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(204);
  });
  // 【補足】検証内容: 逆に Origin 側に :80 が明示されている場合は、ブラウザが送る正規形ではないので 403。
  // （Host 側だけを正規化し、Origin はブラウザの直列化形式そのものと比較するため）
  it('keeps the wall for a default-port Origin mismatch', async () => {
    const response = await request(app())
      .post('/probe')
      .set('Host', '192.168.1.2:80')
      .set('Origin', 'http://192.168.1.2:80')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(403);
  });
  it('keeps the wall when only the other scheme default port would strip', async () => {
    // :443 is not the http default port — only the scheme's own default port
    // may be stripped, so this Origin must never match a :443 Host.
    // :443 は http の既定ポートではない — 取り除いてよいのはそのスキーム自身の既定ポートだけなので、
    // この Origin が :443 の Host と一致してはならない。
    const response = await request(app())
      .post('/probe')
      .set('Host', '192.168.1.2:443')
      .set('Origin', 'http://192.168.1.2')
      .set('Authorization', 'Bearer secret');
    expect(response.status).toBe(403);
  });
  // 【補足】検証内容: Local Control 用リスナー（tagListener で kind: 'local-control' と印を付けたサーバー）
  // 経由のリクエストは、primary リスナーではないため例外の対象外となり、同一オリジンでも 403 になること。
  // Local Control は独自の資格情報体系を持つため、このミドルウェアで Origin を外してはならない【推測】。
  it('excludes Local Control listeners from the exception', async () => {
    const handler = express();
    installRemoteSelfOriginMiddleware(handler, '0.0.0.0', 'secret');
    handler.use(denyBrowserOriginCors);
    handler.post('/probe', (_req, res) => res.sendStatus(204));
    const server = createServer(handler);
    tagListener(server, {
      kind: 'local-control',
      authority: '192.168.1.2:4170',
      origin: 'http://192.168.1.2:4170',
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const response = await request(server)
        .post('/probe')
        .set('Host', '192.168.1.2:4170')
        .set('Origin', 'http://192.168.1.2:4170')
        .set('Authorization', 'Bearer secret');
      expect(response.status).toBe(403);
    } finally {
      server.close();
    }
  });
});

// 【補足】TLS（https）で待ち受けた場合に、スキームを X-Forwarded-Proto ではなく実ソケット（TLSSocket）から
// 判定し、https 既定ポート :443 だけを Host から取り除くことを、実際の https サーバーで検証する。
describe('remote same-origin over TLS', () => {
  // Long-lived self-signed cert (CN=localhost, SAN IP:127.0.0.1), used only
  // to put a real TLSSocket under the middleware. Not a real secret.
  // 有効期限の長い自己署名証明書（CN=localhost, SAN IP:127.0.0.1）。ミドルウェアの下に本物の
  // TLSSocket を置くためだけに使う。本物の秘密情報ではない。
  const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUfuVC8Ulq3HIg+1tf36JrjAa6dr4wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MDYzMDAyMjIxOVoYDzIxMjYw
NjA2MDIyMjE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCnEk5caJsr2ShJwi4bkAMr1/IzzueiUFbnnqs3XpaB
ANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2MVHoDMH3zx4V36VcXUaeR+/wZbFRN
94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATGJZkzmGT8+M5CqDCW4isHlpGvbn0T
SdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wTAOIM8e8HC1VTMw1OhXDAus6ro7z+
u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7kmYwT9J1Gyw9cQQj8vcipyLq6q3Hz
iMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIYshAYRsKNAgMBAAGjbzBtMB0GA1Ud
DgQWBBSM8bvfq77vXg5fsuhYGXsLuKjqxzAfBgNVHSMEGDAWgBSM8bvfq77vXg5f
suhYGXsLuKjqxzAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEAGUBgaBYEO119e28j61PTijfhw7mV
Q8AxlUjlv+HHx+IAPR+E8w7jiS97oxvFSIkmbV+FAQOWwTE+oNvrL5qSFlG7cI60
wj+Jxwxr+/SShV5Jm7JlynAGxOvOZ1mfxzyGrlm5cg4hoRvcoWAtB/qtiIyFIz/s
fDAdZiFXRoTaZnpyPWA6iydf3mc0ZOastHib+mlFb+aedKz9by/f2Z1CY6RfckEj
20c9Mar85RYkVtVTIWNSwItASmQVBaoXsXK33y4C0P1NmPoYBzyPSXsOlmIZXui5
WYj2mrPe2DL5gCeNUxMhmzgv0bgoYiksHmdyNjRmO5AQlcdjX/7CHg0zEQ==
-----END CERTIFICATE-----
`;
  const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCnEk5caJsr2ShJ
wi4bkAMr1/IzzueiUFbnnqs3XpaBANxpIZxi8WN1gf8MoAOioZteH51Q2nz8Zb2M
VHoDMH3zx4V36VcXUaeR+/wZbFRN94NlzYCXPnzPH+Mw/vle1PTM/boPON8F4ATG
JZkzmGT8+M5CqDCW4isHlpGvbn0TSdmqnmzihNBdaREVVkGJYa7JSFcgRth52+wT
AOIM8e8HC1VTMw1OhXDAus6ro7z+u5XKGpG+JfsCpimNPYzNOPSkIr/QmxuaMq7k
mYwT9J1Gyw9cQQj8vcipyLq6q3HziMhxUXbWp7moi4e6CzxLKyPrWwhuh+3SXqIY
shAYRsKNAgMBAAECggEAQW/tG0qphEog+orAznDgnRqOtfYTScLX1w6RlzVIE60H
p3HPs/1B7HOHNyWxZtCPbxVI47NAAwfCbyVjSL6EhqgeQbI2N173GDmvKzH/7y3D
3GraM+L4tZOSw80KVTdpzqSObInk6IMuu4FceRX2cBLvjrIbne1l1yoFU8Yd3SCM
t8J46vMys7Rh4yR0iOl1hFeLYj8KolTdp6uNYTxaHMt363G7/TcJYRqjrLkpBpXJ
dJiP58a3WulvVKVHBjZYVmHLlkvla7LQ9tPRsk0gUQfzNpLzl6oBacrNrRv1F7Oe
keYqt+Kpy9HhZIHt57ahwKmjhjrfIUpyQadF/me0rQKBgQDVbLV6VngGjMSCPQOQ
VZcAMFZ+y1fgaHeVZwuFeRlCEHBDDmw5eWdUdUQNIRckpqf0IlU39aP/cLgjNZ0W
nmxfUwhdgEMam2aHZ/8eqrOl0HTa+F5PWz8NPLKsQ970vPb1XCsoEtDVXEsMqK+s
4h+zjRzy6lLy2cWvYZrDr/KwywKBgQDIZmitKO0MIJOWeqwI3MQvbBXCz9aEIG+3
0ISQreD/7Z/IEcwrMpDD+z1sOj9OUO2GFflECdhtqo416cv3uo8LLABxuzsYOgug
ZPgW9oPKVRLfqc43/n0JMtIvS+Na/7C/nCNwcZZZU91V+VG4+1rexINQybnCRbQw
cBZLcX8nBwKBgQDMdZhl2vChVbnsCwee/l/qjmROk/9bvLjTKCSheaH46Eaj9u03
IlcbUjwfV9QUCJReDYYWVf0GebXuBS64vIyVxbX93SJsGvPeRILjniT8dPd9zvKK
k5+TztJctaiiTWVJKUMu4NevjvtW5UNnHDnCiS1yiYltnbMEkTzyu1yEgQKBgAYk
pYbRX1rk0MFnJ0jqQ5VUkeIz7taEDAiterLYsbIGvcQrT3/vf+KSHBLqQjCLaIyY
tdhxGNJbzRo3/YmtjV8BTU4vOCOI+/xBvB0wF2AndXmnweuTgI+8oBbVE7YhanCl
P6zdvocke/97shailemISqI6XNhovJpThUtwwj4XAoGATwSvzX0VLRpoWwDl30oi
hxyfpb0iCzGik49j/oL+ZB5C8F8AdBpza8eTXJAeAVP7L5nvWffMgvcXs5sGMF7e
ARaOwZHpfsTw4Aq74yAWUKXumVGFXQpZMRj/QWgQEItTYF7rJVARIssv5miDbHvW
1Qm2tDpPnmCd1BedIYWCnHA=
-----END PRIVATE KEY-----
`;

  // 【補足】TLS サーバーの /probe に指定ヘッダーで POST し、応答ステータスコードを返すヘルパー。
  // Node の https.request はイベント駆動なので Promise で包み、'response' → 'end' で resolve する。
  // response.resume() は本文を読み捨ててストリームを最後まで流し、'end' を発火させるため。
  function probeTls(
    server: Server,
    headers: Record<string, string>,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      // An IP literal cannot be SNI. Keep it only in Host/Origin while the
      // loopback TLS handshake uses its valid hostname.
      // IP アドレスのリテラルは SNI（Server Name Indication）に使えない。IP は Host/Origin ヘッダーにだけ
      // 置き、ループバックの TLS ハンドシェイクには有効なホスト名（localhost）を使う。
      const request = httpsRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        servername: 'localhost',
        method: 'POST',
        path: '/probe',
        headers,
      });
      request.once('error', reject);
      request.once('response', (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
        response.once('error', reject);
      });
      request.end();
    });
  }

  // 【補足】本番と同じミドルウェア構成の https サーバーを一時的に起動して run() に渡し、終了後に必ず
  // サーバーを閉じ、変更した環境変数を元に戻す（try/finally で後始末を保証）。
  async function withTlsServer(
    run: (server: Server) => Promise<void>,
  ): Promise<void> {
    const handler = express();
    installRemoteSelfOriginMiddleware(handler, '0.0.0.0', 'secret');
    handler.use(denyBrowserOriginCors);
    handler.use(bearerAuth('secret'));
    handler.post('/probe', (_req, res) => res.sendStatus(204));
    const server = createHttpsServer({ cert: TLS_CERT, key: TLS_KEY }, handler);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    // The fixture is self-signed; the client half of the handshake must not
    // anchor it while the server half keeps real TLSSocket semantics.
    // フィクスチャは自己署名なので、ハンドシェイクのクライアント側ではそれを信頼の起点として検証させない
    // （NODE_TLS_REJECT_UNAUTHORIZED=0）。一方サーバー側は本物の TLSSocket の振る舞いを保つ。
    const previous = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    try {
      await run(server);
    } finally {
      if (previous === undefined)
        delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = previous;
      server.close();
    }
  }

  // 【補足】検証内容: TLS 接続では scheme が https と判定され、Host の :443 が除去されて
  // 'https://192.168.1.2' と一致すること（トークン有り 204、無し 401）。
  it('derives the scheme from the socket and strips :443 from Host', async () => {
    await withTlsServer(async (server) => {
      const authed = await probeTls(server, {
        Host: '192.168.1.2:443',
        Origin: 'https://192.168.1.2',
        Authorization: 'Bearer secret',
      });
      expect(authed).toBe(204);
      const unauthed = await probeTls(server, {
        Host: '192.168.1.2:443',
        Origin: 'https://192.168.1.2',
      });
      expect(unauthed).toBe(401);
    });
  });

  // 【補足】検証内容: TLS 接続で http の Origin、:443 を明示した Origin、ポート違いの Origin はいずれも 403。
  it('keeps the wall for a scheme mismatch or an explicit :443 Origin', async () => {
    await withTlsServer(async (server) => {
      for (const origin of [
        'http://192.168.1.2',
        'https://192.168.1.2:443',
        'https://192.168.1.2:4171',
      ]) {
        const response = await probeTls(server, {
          Host: '192.168.1.2:443',
          Origin: origin,
          Authorization: 'Bearer secret',
        });
        expect(response).toBe(403);
      }
    });
  });

  it('never strips :80 from an https Host', async () => {
    // The crossed arm of the http :443 pin: only the scheme's own default
    // port may be stripped, so an :80 Host under https never matches.
    // 上の「http で :443」の固定テストと対になる交差ケース: 取り除いてよいのはスキーム自身の既定ポート
    // だけなので、https 下での :80 の Host は決して一致しない。
    await withTlsServer(async (server) => {
      const response = await probeTls(server, {
        Host: '192.168.1.2:80',
        Origin: 'https://192.168.1.2',
        Authorization: 'Bearer secret',
      });
      expect(response).toBe(403);
    });
  });
});
