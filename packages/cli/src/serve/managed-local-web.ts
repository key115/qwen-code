/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import express from 'express';
import type { Application, ErrorRequestHandler } from 'express';
import { isLoopbackAddress } from './loopback-binds.js';

// 【補足】このファイルの役割: WebShell を配信するゲートウェイ（Express）から、ループバック上の Java 製
// コントロールプレーンへ API リクエストとターミナル用 WebSocket を中継（リバースプロキシ）する。
// ブラウザーは Java に直接アクセスせず、ゲートウェイがテナント/アクター情報と HMAC 署名を付けて転送する。
// 主な利用箇所: packages/cli/src/serve/server.ts（mountManagedLocalWeb()、WebSocket upgrade 時の
// forwardManagedTerminalUpgrade()）、managed-web-serve.ts、managed-local-serve.ts（signedManagedHeaders()）。

// 【補足】中継設定。javaUrl は Java の origin、signingKey は署名鍵、tenantId/actorId は署名に含める主体、
// productScope / agentId / modelPresets / managedOnly は /managed/boot で WebShell に渡す UI 用の情報。
export interface ManagedLocalWebOptions {
  javaUrl: string;
  signingKey: string;
  tenantId: string;
  actorId: string;
  productScope: string;
  agentId: string;
  managedOnly?: boolean;
  modelPresets?: ReadonlyArray<{
    agentId: string;
    label: string;
    modelId?: string;
  }>;
}

// 【補足】WebSocket upgrade を中継してよいパス（/api/agent/web-shell/v1/sessions/<id>/terminal）。
// `(?!\.{1,2}\/)` は否定先読みで、セッション ID 部分が '.' や '..' で始まるパス操作を弾く。
// 中継してよい WebSocket ハンドシェイクのヘッダーは、要求・応答それぞれ下の許可リストに限る。
const MANAGED_TERMINAL_UPGRADE_PATH =
  /^\/api\/agent\/web-shell\/v1\/sessions\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/terminal$/;

const TERMINAL_REQUEST_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];
const TERMINAL_RESPONSE_HEADERS = [
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

export function isManagedTerminalUpgradePath(rawPath: string): boolean {
  return MANAGED_TERMINAL_UPGRADE_PATH.test(rawPath);
}

/**
 * Relays the terminal WebSocket upgrade to the control plane. The browser
 * cannot set the gateway's bearer on an upgrade, so the terminal carries a
 * single-use ticket in the Sec-WebSocket-Protocol subprotocol instead; the
 * gateway forwards only the WebSocket handshake headers (never cookies or
 * authorization) and lets the control plane consume the ticket. Every other
 * upgrade path stays refused.
 *
 * 日本語
 * ターミナルの WebSocket upgrade をコントロールプレーンへ中継する。ブラウザーは upgrade 要求に
 * ゲートウェイの Bearer トークンを設定できないので、ターミナルは代わりに使い捨てのチケットを
 * Sec-WebSocket-Protocol のサブプロトコルに載せる。ゲートウェイは WebSocket ハンドシェイクのヘッダーだけを
 * 転送し（Cookie や Authorization は決して転送しない）、チケットの消費はコントロールプレーンに任せる。
 * それ以外の upgrade パスはすべて拒否のままである。
 * 【補足】tracked は中継中のソケット集合で、ゲートウェイ終了時に呼び出し側がまとめて破棄するために使う。
 * 上流が 101 を返したら、ブラウザー側に 101 応答を書き戻して両ソケットを pipe で相互接続する。
 * 101 以外の応答なら、そのステータスだけ返して切断する。
 */
export function forwardManagedTerminalUpgrade(
  java: URL,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  tracked: Set<Duplex>,
): void {
  // Track both ends (including the in-flight upgrade) so gateway shutdown can
  // destroy them; closeAllConnections() does not reach upgraded sockets.
  // ゲートウェイ終了時に破棄できるよう、両端（upgrade 途中のものを含む）を追跡する。
  // closeAllConnections() は upgrade 済みのソケットには届かないため。
  tracked.add(socket);
  socket.once('close', () => tracked.delete(socket));
  const headers: Record<string, string> = {
    connection: 'Upgrade',
    upgrade: 'websocket',
  };
  for (const name of TERMINAL_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const upstream = httpRequest(java, {
    method: 'GET',
    path: req.url,
    headers,
  });
  // Track the upstream socket as soon as it is assigned — before the 101
  // arrives — so shutdown destroys an in-flight upgrade's control-plane leg
  // too, not just the browser end.
  // 上流ソケットは割り当てられた時点（101 が届く前）で追跡する。そうすれば終了処理で、upgrade 途中の
  // コントロールプレーン側の区間も（ブラウザー側だけでなく）破棄できる。
  upstream.on('socket', (upstreamSocket) => {
    tracked.add(upstreamSocket);
    upstreamSocket.once('close', () => tracked.delete(upstreamSocket));
  });
  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    tracked.add(upstreamSocket);
    upstreamSocket.once('close', () => tracked.delete(upstreamSocket));
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
    ];
    for (const name of TERMINAL_RESPONSE_HEADERS) {
      const value = upstreamRes.headers[name];
      if (typeof value === 'string') lines.push(`${name}: ${value}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    upstreamSocket.on('error', () => socket.destroy());
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    // After the 101 Node detaches the socket from the ClientRequest, so the
    // outer upstream.destroy() on browser close is a no-op on this leg. An
    // abrupt browser teardown (RST) emits 'close' without 'end', which pipe
    // does not forward; destroy the tunnel explicitly or the control-plane
    // relay never sees EOF and the PTY plus its durable hold leak.
    // 101 の後、Node はソケットを ClientRequest から切り離すので、ブラウザー切断時の外側の upstream.destroy() は
    // この区間には効かない。ブラウザーが突然切断（RST）すると 'end' 無しで 'close' だけが発生し、pipe はそれを
    // 転送しない。トンネルを明示的に破棄しないと、コントロールプレーン側の中継が EOF を受け取れず、
    // PTY とその永続的な保持（hold）がリークする。
    socket.once('close', () => upstreamSocket.destroy());
  });
  upstream.on('response', (res) => {
    socket.write(
      `HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? ''}\r\n` +
        'Connection: close\r\n\r\n',
    );
    res.destroy();
    socket.destroy();
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  // Shutdown destroys the tracked browser socket, which emits 'close' (not
  // 'error'); tear down the in-flight upstream request too, or it survives
  // close() and a late 101 is relayed to a client that no longer exists.
  // 終了処理は追跡中のブラウザーソケットを破棄し、それは（'error' ではなく）'close' を発生させる。
  // その時点で進行中の上流リクエストも破棄する。そうしないとそれが close() 後も生き残り、
  // 遅れて届いた 101 が既に存在しないクライアントへ中継されてしまう。
  socket.once('close', () => upstream.destroy());
  upstream.end();
}

// 【補足】Java コントロールプレーンの署名認証（qwen-broker-auth-v1）用ヘッダーを作る。
// 正規化文字列 = 改行区切りで [方式名, メソッド, パス, クエリ, テナント, アクター, UNIX 秒, ボディの SHA-256,
// 冪等キー]。これを signingKey で HMAC-SHA256 し、`X-Qwen-Signature: v1=<hex>` として付ける。
// タイムスタンプを含めるのはリプレイ攻撃対策、ボディのハッシュを含めるのは改ざん検知のため【推測】。
export function signedManagedHeaders(options: {
  method: string;
  path: string;
  body: Buffer;
  signingKey: string;
  tenantId: string;
  actorId: string;
  idempotencyKey?: string;
}): Record<string, string> {
  const queryIndex = options.path.indexOf('?');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const canonical = [
    'qwen-broker-auth-v1',
    options.method,
    queryIndex < 0 ? options.path : options.path.slice(0, queryIndex),
    queryIndex < 0 ? '' : options.path.slice(queryIndex + 1),
    options.tenantId,
    options.actorId,
    timestamp,
    createHash('sha256').update(options.body).digest('hex'),
    options.idempotencyKey ?? '',
  ].join('\n');
  return {
    'X-Qwen-Tenant-Id': options.tenantId,
    'X-Qwen-Actor-Id': options.actorId,
    'X-Qwen-Signature-Timestamp': timestamp,
    'X-Qwen-Signature': `v1=${createHmac('sha256', options.signingKey).update(canonical).digest('hex')}`,
    ...(options.idempotencyKey === undefined
      ? {}
      : { 'Idempotency-Key': options.idempotencyKey }),
  };
}

// 【補足】上流（Java）の応答からブラウザーへ転送してよいヘッダーの許可リスト（Set-Cookie 等は転送しない）。
// ARTIFACT_CONTENT は成果物（artifact）の本体ダウンロード用パスで、GET/HEAD のみ中継する。
const RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'etag',
  'retry-after',
  'x-qwen-request-id',
  'x-qwen-idempotent-replay',
];
const ARTIFACT_CONTENT =
  /^\/v1\/agents\/sessions\/[^/?]+\/artifacts\/[^/?]+\/content$/u;

// 【補足】Java の URL が「http・ループバックアドレス・認証情報なし・パス/クエリ/フラグメントなし」の
// origin であることを確認する。署名付きリクエストを外部ホストへ送ってしまうのを防ぐ。
export function parseManagedLocalJavaUrl(javaUrl: string): URL {
  const java = new URL(javaUrl);
  if (
    java.protocol !== 'http:' ||
    !isLoopbackAddress(java.hostname) ||
    java.username ||
    java.password ||
    java.pathname !== '/' ||
    java.search ||
    java.hash
  ) {
    throw new Error('Managed local Java URL must be a loopback HTTP origin.');
  }
  return java;
}

export function mountManagedLocalWeb(
  app: Application,
  options: ManagedLocalWebOptions,
): void {
  // 【補足】登録するルート:
  // 1. GET /managed/boot — WebShell が起動時に読む設定（マネージドモード、モデルプリセット等）。
  // 2. /api/agent/web-shell/v1/* と成果物本体 — ボディを生のまま（最大 10 MiB、展開なし）受け取り、
  //    パス形式の検査、Idempotency-Key ヘッダーの重複禁止を経て、署名ヘッダーと許可したヘッダー
  //    （content-type, accept, if-match, range）だけを付けて Java へ転送し、応答をストリームで返す。
  //    上流エラーはヘッダー送信前なら 502、送信後なら接続破棄。ブラウザー切断時は上流も破棄。
  // 3. それ以外の Java 系パス（/api/agent, /v1/agents, 内部 API）は 404 で塞ぐ（内部 API を外部に晒さない）。
  // 4. ボディ解析エラーは 413（サイズ超過）または 400。
  const java = parseManagedLocalJavaUrl(options.javaUrl);
  app.get('/managed/boot', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      mode: 'managed',
      productScope: options.productScope,
      agentId: options.agentId,
      enableWorkspaceBinding: true,
      modelPresets: options.modelPresets,
      ...(options.managedOnly ? { managedOnly: true } : {}),
    });
  });
  app.use(
    ['/api/agent/web-shell/v1', ARTIFACT_CONTENT],
    express.raw({ type: () => true, limit: 10 * 1024 * 1024, inflate: false }),
    (req, res) => {
      const rawPath = req.originalUrl.split('?')[0]!;
      if (
        !(
          /^\/api\/agent\/web-shell\/v1\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/?$/iu.test(
            rawPath,
          ) ||
          ((req.method === 'GET' || req.method === 'HEAD') &&
            ARTIFACT_CONTENT.test(rawPath))
        )
      ) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      let idempotencyHeaders = 0;
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        if (req.rawHeaders[index]?.toLowerCase() === 'idempotency-key') {
          idempotencyHeaders++;
        }
      }
      if (idempotencyHeaders > 1) {
        res.status(400).json({ error: 'invalid_request' });
        return;
      }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const idempotencyKey = req.get('idempotency-key');
      const headers: Record<string, string> = {
        ...signedManagedHeaders({
          method: req.method,
          path: req.originalUrl,
          body,
          signingKey: options.signingKey,
          tenantId: options.tenantId,
          actorId: options.actorId,
          idempotencyKey,
        }),
        'content-length': String(body.byteLength),
      };
      for (const name of ['content-type', 'accept', 'if-match', 'range']) {
        const value = req.get(name);
        if (value !== undefined) headers[name] = value;
      }
      const upstream = httpRequest(
        java,
        { method: req.method, path: req.originalUrl, headers },
        (response) => {
          res.status(response.statusCode ?? 502);
          for (const name of RESPONSE_HEADERS) {
            const value = response.headers[name];
            if (value !== undefined) res.setHeader(name, value);
          }
          res.setHeader('cache-control', 'no-store');
          res.setHeader('x-content-type-options', 'nosniff');
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else res.status(502).json({ error: 'managed_service_unavailable' });
      });
      res.once('close', () => upstream.destroy());
      upstream.end(body);
    },
  );
  app.use(
    [
      '/api/agent',
      '/v1/agents',
      '/internal/managed-session-store',
      '/internal/runtime-broker',
    ],
    (_req, res) => {
      res.status(404).json({ error: 'not_found' });
    },
  );
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    res
      .status(error?.type === 'entity.too.large' ? 413 : 400)
      .json({ error: 'invalid_request' });
  };
  app.use(handleError);
}
