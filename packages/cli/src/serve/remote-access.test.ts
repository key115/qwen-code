/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import * as os from 'node:os';
import { RemoteAccessService } from './remote-access.js';
import { CredentialStore } from './local-control/credentials.js';
import {
  allowOriginCors,
  bearerAuth,
  hostAllowlist,
  MutableOriginAllowlist,
  parseAllowOriginPatterns,
} from './auth.js';
import { registerRemoteAccessRoutes } from './routes/remote-access.js';

// 【補足】このファイルの役割: packages/cli/src/serve/remote-access.ts の RemoteAccessService と
// packages/cli/src/serve/routes/remote-access.ts の管理ルート（/remote-access/enable 等）を、
// 実際の HTTP サーバーを立てて結合的に検証するテスト。
// - 「主（primary）」リスナー: 127.0.0.1 のランダムポートで待ち受ける通常のデーモン相当。
// - 「リモート」リスナー: enable で動的に開かれる第 2 のリスナー。同じ Express app を共有するが、
//   リモートトークン（Bearer）と許可オリジン（Origin）が必要になる。
// 検証内容: トークンの発行・再発行・失効、ローカル側のみが管理操作できること、ポート衝突時の拒否、
// CORS プリフライトと許可オリジン、内部エラー詳細の非開示、TCP keepalive の設定。

// 【補足】node:os を部分モックする。importOriginal で本物のモジュールを読み込み、スプレッド構文 `...` で
// 全メンバーを引き継いだうえで networkInterfaces だけを vi.fn() に差し替える。
// これでリモートリスナーのバインド先候補を 127.0.0.1 に固定し、テスト環境の NIC 構成に依存しないようにする。
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  networkInterfaces: vi.fn(),
}));

let primary: Server;
let service: RemoteAccessService;
let local: string;
const session = { id: 'existing-session', progress: 0 };

// 【補足】各テスト前の準備:
// 1. networkInterfaces が「internal=false の 127.0.0.1」を返すようにする（ループバックを外部 NIC に見せかける）。
// 2. Express app を作り、ポート 0（OS が空きポートを割り当て）で主リスナーを起動する。
// 3. 本番と同様のミドルウェア（Host ヘッダー検査 → CORS → Bearer 認証 → JSON パース）を順に積む。
// 4. 動作確認用に GET /session（固定オブジェクトを返す）を登録する。
// 5. RemoteAccessService と管理ルートを登録する。trustedLoopbackMode: true でループバックからの
//    管理操作を許可し、mutate は何もしないゲートに差し替えている。
// WebSocket の付け外し（attach/detachWebSocket）はこのテストでは不要なので空関数。
beforeEach(async () => {
  vi.mocked(os.networkInterfaces).mockReturnValue({
    test: [
      {
        address: '127.0.0.1',
        family: 'IPv4',
        internal: false,
        netmask: '255.0.0.0',
        mac: '00:00:00:00:00:00',
        cidr: '127.0.0.1/8',
      },
    ],
  });
  const app = express();
  const credentials = new CredentialStore();
  primary = createServer(app);
  await new Promise<void>((resolve) => primary.listen(0, '127.0.0.1', resolve));
  const port = (primary.address() as { port: number }).port;
  local = `http://127.0.0.1:${port}`;
  app.use(hostAllowlist('127.0.0.1', () => port));
  app.use(
    allowOriginCors(new MutableOriginAllowlist(parseAllowOriginPatterns([]))),
  );
  app.use(bearerAuth(credentials));
  app.use(express.json());
  app.get('/session', (_req, res) => res.json(session));
  service = new RemoteAccessService({
    app,
    credentials,
    getPort: () => port,
    attachWebSocket: () => {},
    detachWebSocket: () => {},
  });
  registerRemoteAccessRoutes(app, {
    service,
    primaryHostname: '127.0.0.1',
    trustedLoopbackMode: true,
    mutate: () => (_req, _res, next) => next(),
  });
});

// 【補足】後始末: リモートリスナーを閉じ、主リスナーの keep-alive 接続も強制切断してから close する
// （closeAllConnections がないと close() が既存接続の終了を待ってテストがハングしうる）。
afterEach(async () => {
  await service.dispose();
  primary.closeAllConnections();
  await new Promise<void>((resolve) => primary.close(() => resolve()));
  vi.restoreAllMocks();
});

// 【補足】ローカル（主リスナー）経由で POST /remote-access/<action> を呼ぶヘルパー。
// Origin も Authorization も付けない＝「このマシン上の信頼された管理者」からの操作を表す。
async function manage(action: string, body: object = {}) {
  return fetch(`${local}/remote-access/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// 【補足】リモートアクセスのライフサイクル全体を通しで検証する:
// 1. enable の応答にはトークンが含まれない（reveal でのみ取得できる＝不用意な漏えい防止）。
// 2. リモート URL では誤ったトークンが 401、正しいトークンなら同じ app の /session が返り CORS ヘッダーも付く
//    （http://localhost:5273 は LOCAL_ORIGINS のワイルドカードポートで許可される）。
// 3. リモート経由で管理ルート（disable）を叩くと 403 ＝ リモートトークンでは管理操作できない
//    （routes/remote-access.ts の canManage は、リスナー識別子が 'primary' であることを要求する。
//    このテストでは両リスナーとも 127.0.0.1 なので、接続元アドレスではなくリスナー種別で弾かれる）。
// 4. reset-token で旧トークンは即時無効、新トークンは有効。
// 5. disable 後もローカルの /session は引き続き使え（主リスナーは影響を受けない）、リモート URL は接続自体が失敗する。
it('enables the same application through local management and revokes only remote access', async () => {
  expect(service.status().active).toBe(false);
  const enabled = await (await manage('enable', { port: 0 })).json();
  expect(enabled.active).toBe(true);
  expect(enabled.token).toBeUndefined();
  const { token } = await (await manage('reveal')).json();
  const origin = 'http://localhost:5273';
  const remote = (secret: string) =>
    fetch(`${enabled.url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${secret}` },
    });
  expect((await remote('wrong')).status).toBe(401);
  const response = await remote(token);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(await response.json()).toEqual(session);
  const denied = await fetch(`${enabled.url}/remote-access/disable`, {
    method: 'POST',
    headers: { Origin: origin, Authorization: `Bearer ${token}` },
  });
  expect(denied.status).toBe(403);
  const reset = await (await manage('reset-token')).json();
  expect(reset.token).not.toBe(token);
  expect((await remote(token)).status).toBe(401);
  expect((await remote(reset.token)).status).toBe(200);
  await manage('disable');
  expect(service.status().active).toBe(false);
  session.progress += 1;
  expect(await (await fetch(`${local}/session`)).json()).toEqual(session);
  await expect(remote(reset.token)).rejects.toThrow();
});

// 【補足】port を省略すると getPort()＝主リスナーと同じポートで開こうとして EADDRINUSE になる。
// その場合に別ポートへ勝手にフォールバックせず 409 + code 'EADDRINUSE' を返し、
// リモートは非アクティブのまま、主リスナーも正常に動き続けることを確認する。
it('refuses collisions without changing the local listener or selecting another port', async () => {
  const response = await manage('enable');
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('EADDRINUSE');
  expect(service.status().active).toBe(false);
  expect((await fetch(`${local}/session`)).status).toBe(200);
});

// 【補足】CORS（Cross-Origin Resource Sharing）の挙動を検証する:
// - ブラウザが送るプリフライト（OPTIONS）に 204 で応え、PUT メソッドや ACP 用の独自ヘッダー
//   （Acp-Connection-Id / Acp-Session-Id）を許可リストに含めること。
// - 未登録のオリジン https://shell.example は 403、origins で登録した後は 200 になること。
// - 無関係なオリジンや 'null'（file:// やサンドボックス iframe から送られる値）は引き続き 403。
// - ワイルドカード '*' の登録は 409 で拒否されること（正確なオリジンのみ受け付ける）。
it('handles preflight and exact custom origins without allowing unrelated pages', async () => {
  const { url } = await (await manage('enable', { port: 0 })).json();
  const { token } = await (await manage('reveal')).json();
  const probe = (origin: string) =>
    fetch(`${url}/session`, {
      headers: { Origin: origin, Authorization: `Bearer ${token}` },
    });
  const preflight = await fetch(`${url}/session`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://127.0.0.1:54321',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers':
        'authorization, acp-connection-id, acp-session-id',
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toContain(
    'PUT',
  );
  expect(preflight.headers.get('access-control-allow-headers')).toContain(
    'Acp-Connection-Id',
  );
  expect(preflight.headers.get('access-control-allow-headers')).toContain(
    'Acp-Session-Id',
  );
  expect((await probe('https://shell.example')).status).toBe(403);
  await manage('origins', { origins: ['https://shell.example'] });
  expect((await probe('https://shell.example')).status).toBe(200);
  expect((await probe('https://unrelated.example')).status).toBe(403);
  expect((await probe('null')).status).toBe(403);
  expect((await manage('origins', { origins: ['*'] })).status).toBe(409);
});

// 【補足】想定外の例外（ここでは TLS 鍵ファイルのパスを含む ENOENT）が起きても、クライアントには
// 汎用的な 500 + code 'remote_access_failed' だけを返し、内部のファイルパスを漏らさないことを確認する。
// vi.spyOn(...).mockRejectedValueOnce は 1 回だけ Promise を reject させるスタブ。
// (R1-6) はレビュー指摘番号と思われる【推測】。
it('does not echo internal error detail to the client on an unexpected failure (R1-6)', async () => {
  const secretPath = '/etc/qwen/tls/server-key.pem';
  vi.spyOn(service, 'enable').mockRejectedValueOnce(
    new Error(`ENOENT: no such file or directory, open '${secretPath}'`),
  );
  const response = await manage('enable', { port: 0 });
  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body.code).toBe('remote_access_failed');
  expect(body.error).toBe('Remote access operation failed.');
  expect(JSON.stringify(body)).not.toContain(secretPath);
});

it('enables TCP keepalive on accepted remote-access sockets', async () => {
  // The remote-access listener serves the same app behind NATs; it must
  // register the same keepalive policy as the primary listener (R1-3).
  // リモートアクセス用リスナーは NAT の向こうでも同じ app を提供するため、
  // 主リスナーと同じ keepalive 方針を登録しなければならない（R1-3）。
  // 【補足】NAT ルーターはアイドル状態の TCP 接続を黙って破棄することがあるため、keepalive で定期的に
  // パケットを流して接続を維持する。Socket.prototype.setKeepAlive をスパイし、受け付けたソケットに
  // setKeepAlive(true, 30_000)（SOCKET_KEEPALIVE_IDLE_MS）が呼ばれたかを確認する。
  // 生の TCP 接続（net.connect）で接続だけして即切断し、HTTP リクエストは送らない。
  const net = await import('node:net');
  const spy = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
  try {
    const enabled = await (await manage('enable', { port: 0 })).json();
    expect(enabled.active).toBe(true);
    const url = new URL(enabled.url);
    await new Promise<void>((resolve, reject) => {
      const sock = netConnect(Number(url.port), url.hostname, () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', reject);
    });
    // The server-side 'connection' handler runs after the client's
    // connect callback; let the accept settle before asserting.
    // サーバー側の 'connection' ハンドラーはクライアントの接続コールバックより後に走るので、
    // アサートの前に accept 処理が落ち着くのを待つ。
    await new Promise((r) => setTimeout(r, 100));
    expect(spy).toHaveBeenCalledWith(true, 30_000);
    await manage('disable');
  } finally {
    spy.mockRestore();
  }
});
