/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-local-web.ts の単体テスト。このモジュールは WebShell を配信する
// ゲートウェイ（Express、いわゆるフロントドア）から、ループバック上の Java 製コントロールプレーンへ
// API リクエストとターミナル用 WebSocket を中継（リバースプロキシ）する。
// ブラウザーは Java に直接アクセスせず、ゲートウェイがテナント/アクター情報と HMAC 署名を付け直して転送する。
// テストでは本物の Java の代わりに Node の http サーバー（java 変数）を立て、受け取ったリクエストを calls に記録する。
// 主な観点: 署名の互換性、ブラウザー由来の身元・秘密ヘッダーの除去、許可パスの限定、Origin/Host 検査
// （DNS リバインディング対策）、本文サイズ上限、SSE ストリーミングと切断伝播、WebSocket の後片付け。
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServeApp } from './server.js';
import { getServeAppLifecycle } from './serve-app-lifecycle.js';
import {
  forwardManagedTerminalUpgrade,
  signedManagedHeaders,
  mountManagedLocalWeb,
} from './managed-local-web.js';

// 【補足】HMAC 署名用のテスト鍵（32 文字）。
const SIGNING_KEY = '0123456789abcdef0123456789abcdef';

// 【補足】署名ヘッダー生成関数（signedManagedHeaders）のテスト。
describe('signedManagedHeaders', () => {
  afterEach(() => vi.restoreAllMocks());

  // 【補足】検証内容: Java 側の署名検証と同じ計算になること。日本語・中国語などの生 UTF-8 本文、
  // エンコード済みクエリ（%2F や +）、冪等性キー（Idempotency-Key）を含めても、期待どおりの署名値になる。
  // Date.now を固定して時刻依存を無くし、既知の正解値（Java 実装と突き合わせた値【推測】）と比較している。
  it('matches the Java signature over raw UTF-8, encoded query and idempotency key', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    expect(
      signedManagedHeaders({
        method: 'POST',
        path: '/api/agent/web-shell/v1/sessions/create?a=1%2F2&b=hello+world',
        body: Buffer.from('{"message":"汉字\\n"}'),
        signingKey: SIGNING_KEY,
        tenantId: 'local',
        actorId: 'owner',
        idempotencyKey: 'request-1',
      }),
    ).toEqual({
      'X-Qwen-Tenant-Id': 'local',
      'X-Qwen-Actor-Id': 'owner',
      'X-Qwen-Signature-Timestamp': '1700000000',
      'X-Qwen-Signature':
        'v1=245591f2cf83a9019a7c039cff1ec31a3142597761b4d1a9d54de509a8e0f02e',
      'Idempotency-Key': 'request-1',
    });
  });
});

// 【補足】フロントドア全体（createServeApp に managedLocalWeb を組み込んだもの）の統合寄りテスト。
describe('Managed local front door', () => {
  let directory: string;
  let java: ReturnType<typeof createServer>;
  let web: { url: string; close(): Promise<void> } | undefined;
  let handler: (request: IncomingMessage, response: ServerResponse) => void;
  const calls: Array<{
    method?: string;
    url?: string;
    headers: IncomingMessage['headers'];
    body: Buffer;
  }> = [];
  let javaUrl: string;

  // 【補足】各テストの前準備:
  // 1. 一時ディレクトリに WebShell の index.html と静的アセットを置く
  // 2. 偽の Java サーバーを 127.0.0.1 のランダムポートで起動（受信内容を calls に記録し、handler で応答）
  // 3. createServeApp で Bearer 認証必須のフロントドアを作り、別のランダムポートで起動する
  // port は listen 後に決まるため、`() => port` という関数で遅延して参照させている。
  beforeEach(async () => {
    calls.length = 0;
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-managed-web-'));
    await mkdir(path.join(directory, 'assets'));
    await writeFile(
      path.join(directory, 'index.html'),
      '<html><head><title>Qwen</title></head><body>app</body></html>',
    );
    await writeFile(path.join(directory, 'assets', 'app-12345678.js'), 'app;');
    handler = (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    };
    java = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      calls.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      handler(request, response);
    });
    await new Promise<void>((resolve) => java.listen(0, '127.0.0.1', resolve));
    const address = java.address();
    if (typeof address !== 'object' || !address)
      throw new Error('Missing port');
    javaUrl = `http://127.0.0.1:${address.port}`;
    let port = 0;
    const app = createServeApp(
      {
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        port,
        workspace: directory,
        token: 'browser-token',
        requireAuth: true,
      },
      () => port,
      { webShellDir: directory, managedLocalWeb: options() },
    );
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const publicAddress = server.address();
    if (!publicAddress || typeof publicAddress === 'string')
      throw new Error('Missing public port');
    port = publicAddress.port;
    web = {
      url: `http://127.0.0.1:${port}`,
      async close() {
        await getServeAppLifecycle(app)?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  });

  // 【補足】フロントドアの中継設定。modelPresets は Web UI に提示するモデルの選択肢。
  function options() {
    return {
      javaUrl,
      signingKey: SIGNING_KEY,
      tenantId: 'local',
      actorId: 'owner',
      productScope: 'local:installation-1',
      agentId: 'qwen-code',
      modelPresets: [{ agentId: 'agent_local', label: 'Local model' }],
    };
  }

  // 【補足】ブラウザー用トークンを付けてフロントドアへリクエストするヘルパー。
  function get(url: string, init?: RequestInit) {
    return fetch(`${web!.url}${url}`, {
      ...init,
      headers: { Authorization: 'Bearer browser-token', ...init?.headers },
    });
  }

  afterEach(async () => {
    await web?.close();
    web = undefined;
    java.closeAllConnections();
    await new Promise<void>((resolve) => java.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】検証内容: 公開 HTML/アセットは認証なしで配信されるが、HTML にはマネージドモードの目印 meta タグだけを入れ、
  // トークンや署名鍵を含めない。クエリ（daemon=, fanout=）で外部 URL を指定されても CSP（Content-Security-Policy）に
  // 反映せず同一オリジンのみに限定する。静的配信なので Java へは一切転送しない（calls が 0 件）。
  it('serves public compiled assets with only a Managed marker and same-origin CSP', async () => {
    const response = await fetch(
      `${web!.url}/?daemon=https://attacker.example&fanout=https://other.example`,
    );
    const html = await response.text();
    expect(html).toContain('<meta name="qwen-managed-app" content="true">');
    expect(html).not.toContain('browser-token');
    expect(html).not.toContain(SIGNING_KEY);
    expect(response.headers.get('content-security-policy')).not.toContain(
      'attacker',
    );
    expect(response.headers.get('content-security-policy')).not.toContain(
      'other.example',
    );
    const asset = await fetch(`${web!.url}/assets/app-12345678.js`);
    expect(await asset.text()).toBe('app;');
    expect(calls).toHaveLength(0);
  });

  // 【補足】検証内容: /managed/boot（起動オプション）と /capabilities は Bearer 認証が必須（無ければ 401）。
  // 認証済みなら boot はキャッシュ禁止（no-store）で公開してよい設定だけを返す。どちらもゲートウェイ内で応答し Java へは転送しない。
  it('requires the front-door bearer for capabilities and public boot options', async () => {
    for (const url of ['/managed/boot', '/capabilities']) {
      const unauthenticated = await fetch(`${web!.url}${url}`);
      expect(unauthenticated.status).toBe(401);
    }
    const response = await get('/managed/boot');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      mode: 'managed',
      productScope: 'local:installation-1',
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
      modelPresets: [{ agentId: 'agent_local', label: 'Local model' }],
    });
    const capabilities = await (await get('/capabilities')).json();
    expect(capabilities).toHaveProperty('workspaces');
    expect(capabilities).toHaveProperty('features');
    expect(calls).toHaveLength(0);
  });

  // 【補足】検証内容: QWEN_SERVE_ACP_HTTP=0 で ACP の WebSocket ディスパッチャーが無効な場合、
  // 到達できないターミナル機能を宣伝するのではなく、アプリ作成時点でエラーにする。
  it('refuses an ACP-disabled configuration instead of advertising an unreachable terminal', () => {
    vi.stubEnv('QWEN_SERVE_ACP_HTTP', '0');
    try {
      expect(() =>
        createServeApp(
          {
            hostname: '127.0.0.1',
            mode: 'http-bridge',
            port: 0,
            workspace: directory,
            token: 'browser-token',
            requireAuth: true,
          },
          () => 0,
          { webShellDir: directory, managedLocalWeb: options() },
        ),
      ).toThrow(/requires the ACP WebSocket dispatcher/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】検証内容: 中継時の書き換え規則。
  // - 本文のバイト列とクエリ文字列は 1 バイトも変えずに転送する（署名が本文ハッシュと生クエリに依存するため）
  // - ブラウザーが送ったテナント/アクター/署名ヘッダーは信用せず、ゲートウェイの値（local / owner）と新しい署名に置き換える
  // - Authorization・Cookie・Origin・内部トークン系ヘッダーは Java へ渡さない
  // - Java からの set-cookie や内部トークン系の応答ヘッダーもブラウザーへ返さない
  // 最後に、正規化文字列（canonical）を自前で組み立てて HMAC-SHA256 を計算し、署名が一致することを確認する。
  it('preserves exact raw bytes and query while replacing browser identity and private headers', async () => {
    handler = (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.setHeader('set-cookie', 'private=value');
      response.setHeader('x-qwen-runtime-broker-token', 'private-secret');
      response.end('{"ok":true}');
    };
    const body = Buffer.from(' { "message" : "汉字\\n" }\n');
    const target = '/api/agent/web-shell/v1/sessions/create?opaque=a%2Fb+c';
    const response = await get(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': 'attacker',
        'X-Qwen-Actor-Id': 'administrator',
        'X-Qwen-Signature': 'forged',
        'X-Qwen-Writer-Token': 'private-secret',
        Cookie: 'secret=value',
        'Idempotency-Key': 'command-1',
        Origin: web!.url,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-qwen-runtime-broker-token')).toBeNull();
    const call = calls[0]!;
    expect(call.url).toBe(target);
    expect(call.body.equals(body)).toBe(true);
    expect(call.headers['x-qwen-tenant-id']).toBe('local');
    expect(call.headers['x-qwen-actor-id']).toBe('owner');
    for (const name of [
      'authorization',
      'cookie',
      'origin',
      'x-qwen-writer-token',
    ]) {
      expect(call.headers[name]).toBeUndefined();
    }
    const canonical = `qwen-broker-auth-v1\nPOST\n/api/agent/web-shell/v1/sessions/create\nopaque=a%2Fb+c\nlocal\nowner\n${call.headers['x-qwen-signature-timestamp']}\n${createHash('sha256').update(body).digest('hex')}\ncommand-1`;
    expect(call.headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', SIGNING_KEY).update(canonical).digest('hex')}`,
    );
  });

  // 【補足】検証内容: /health や通常のセッション API（/session）は Java へ転送せずデーモン自身が処理し、
  // 壊れた JSON には 400 を返す。
  it('keeps ordinary health reads and JSON request handling in the daemon', async () => {
    const response = await get('/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const malformed = await get('/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  // 【補足】検証内容: 成果物（artifact）の本文取得は、厳密に一致するパスの GET/HEAD だけを Java へ中継し、
  // 条件付き取得・範囲取得用のヘッダー（If-Match, Range）を保持する。
  // それ以外（POST、余分なパス、一覧、内部 API、バージョン違い等）は 404 の JSON で拒否し、Java には届かない（calls は 2 件のみ）。
  it('allows only exact artifact content reads and preserves range validators', async () => {
    const target =
      '/v1/agents/sessions/session-1/artifacts/artifact-1/content?revision=abc';
    const response = await get(target, {
      headers: { 'If-Match': '"abc"', Range: 'bytes=0-2' },
    });
    expect(response.status).toBe(200);
    expect(calls[0]?.url).toBe(target);
    expect(calls[0]?.headers['if-match']).toBe('"abc"');
    expect(calls[0]?.headers.range).toBe('bytes=0-2');
    expect((await get(target, { method: 'HEAD' })).status).toBe(200);
    expect(calls[1]?.method).toBe('HEAD');
    for (const [method, url] of [
      ['POST', target],
      [
        'GET',
        '/v1/agents/sessions/session-1/artifacts/artifact-1/content/extra',
      ],
      ['GET', '/v1/agents/sessions/session-1/artifacts'],
      ['GET', '/internal/managed-session-store/v1/write'],
      ['GET', '/internal/runtime-broker/v1/runtimes'],
      ['GET', '/v1/agents'],
      ['GET', '/api/agent/web-shell/v10/sessions/query'],
    ]) {
      const denied = await get(url!, {
        method,
        headers: { Accept: 'text/html' },
      });
      expect(denied.status).toBe(404);
      expect(denied.headers.get('content-type')).toContain('application/json');
    }
    expect(calls).toHaveLength(2);
  });

  // 【補足】検証内容: 他オリジン（Origin: attacker.example）や不正な Host ヘッダー（DNS リバインディング攻撃）からの
  // リクエストは、正しいトークン付きでも 403 で拒否する。Host を任意に指定するため fetch ではなく http.request を使っている。
  it('rejects foreign browser origins and DNS-rebinding Host values', async () => {
    expect(
      (
        await get('/managed/boot', {
          headers: { Origin: 'https://attacker.example' },
        })
      ).status,
    ).toBe(403);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${web!.url}/managed/boot`,
        {
          headers: {
            Host: 'attacker.example',
            Authorization: 'Bearer browser-token',
          },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
        },
      );
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  // 【補足】検証内容: 10 MiB を超える本文は 413 で拒否し、Idempotency-Key ヘッダーが複数あれば 400 で拒否する。
  // どちらも Java に転送する前に弾く（署名対象が曖昧になる要求を通さない）。
  it('bounds signed bodies and refuses repeated idempotency headers before Java', async () => {
    const target = '/api/agent/web-shell/v1/sessions/create';
    const oversized = await get(target, {
      method: 'POST',
      body: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${web!.url}${target}`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer browser-token',
            'Idempotency-Key': ['one', 'two'],
          },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
        },
      );
      request.once('error', reject);
      request.end();
    });
    expect(status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  // 【補足】検証内容: SSE（Server-Sent Events、text/event-stream）の応答は完了を待たずに逐次ブラウザーへ流し、
  // ブラウザーが切断（AbortController.abort）したら Java 側の接続も閉じる（無駄な処理を残さない）。
  it('streams SSE before completion and cancels Java when the browser disconnects', async () => {
    let disconnected = false;
    handler = (_request, response) => {
      response.setHeader('content-type', 'text/event-stream');
      response.write('data: {"ready":true}\n\n');
      response.once('close', () => {
        disconnected = true;
      });
    };
    const controller = new AbortController();
    const response = await get('/api/agent/web-shell/v1/events/stream', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'ready',
    );
    controller.abort();
    await reader.cancel().catch(() => undefined);
    await vi.waitFor(() => expect(disconnected).toBe(true));
  });

  // 【補足】検証内容: ターミナル用 WebSocket の upgrade 要求を Java が 401 で拒否し続けても、
  // 接続ごとのリスナーやソケットが溜まらない（MaxListenersExceededWarning が出ず、tracked が空に戻る）こと。
  // 12 回繰り返すのは、Node の既定のリスナー上限（10）を超えたらリークが警告として表面化するため。
  it('closes repeated keep-alive 401 responses without leaking upstream listeners', async () => {
    handler = (_request, response) => {
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('Content-Length', '0');
      response.writeHead(401);
      response.end();
    };
    const tracked = new Set<import('node:stream').Duplex>();
    const front = createServer();
    front.on('upgrade', (request, socket, head) =>
      forwardManagedTerminalUpgrade(
        new URL(javaUrl),
        request,
        socket,
        head,
        tracked,
      ),
    );
    await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
    const address = front.address();
    if (!address || typeof address === 'string')
      throw new Error('missing front port');
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'MaxListenersExceededWarning')
        warnings.push(warning.message);
    };
    process.on('warning', onWarning);
    try {
      for (let index = 0; index < 12; index++) {
        const status = await new Promise<number>((resolve, reject) => {
          const upgrade = httpRequest(
            `http://127.0.0.1:${address.port}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=ticket-${index}`,
            {
              headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.invalid-ticket',
              },
            },
          );
          upgrade.on('upgrade', () =>
            reject(new Error('rejected ticket was upgraded')),
          );
          upgrade.on('response', (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          });
          upgrade.on('error', reject);
          upgrade.end();
        });
        expect(status).toBe(401);
      }
      await vi.waitFor(() => expect(tracked.size).toBe(0));
      expect(warnings).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      front.closeAllConnections();
      for (const socket of tracked) socket.destroy();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    }
  });

  // 【補足】検証内容: 中継先の javaUrl がループバック（127.0.0.1 等）でなければ設定時点で拒否する。
  // 署名済みリクエストを外部ホストへ送ってしまうことを防ぐ。
  it('refuses non-loopback Java targets', () => {
    expect(() =>
      mountManagedLocalWeb(express(), {
        ...options(),
        javaUrl: 'http://attacker.example',
      }),
    ).toThrow('loopback');
  });
});
