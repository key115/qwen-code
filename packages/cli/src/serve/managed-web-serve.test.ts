/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-web-serve.ts の runManagedWebServe()（`qwen serve` の
// 「Managed Web ゲートウェイ」モード。packages/cli/src/commands/serve.ts から動的 import で呼ばれる）の結合テスト。
// ゲートウェイはブラウザ向けに Web Shell の静的アセットを配信し、短いブラウザトークンで認証したうえで、
// ループバック上の制御プレーン（Java 側。ここでは偽の peer HTTP サーバーで代用）へ HMAC 署名付きで
// リクエストを中継する。主な検証内容:
//   - 公開アセット/認証付き boot、通常デーモンのルート（ファイル・セッション等）を一切公開しないこと
//   - 署名対象の正規化文字列とテナント/アクターの固定（ブラウザからの偽装ヘッダーを上書き）
//   - SSE のストリーミング、Origin 制限、ターミナル WebSocket アップグレードの転送と切断・終了時の後始末
//   - 不正な設定や弱い/共有された資格情報では listen 前に失敗すること

import { createHmac, createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runManagedWebServe } from './managed-web-serve.js';

// 【補足】ブラウザ用トークンと、制御プレーンへの署名に使う運用者（operator）署名鍵。
// 鍵末尾の改行と空白は、ファイル読み込み時のトリム処理を検証するための意図的なもの【推測】。
const browserToken = 'browser-token';
const signingKey = 'operator-signing-key-with-thirty-two-bytes\n ';

describe('dedicated Managed Web gateway', () => {
  let directory: string;
  let configFile: string;
  let keyFile: string;
  let apiUrl: string;
  let peer: ReturnType<typeof createServer>;
  let gateway: Awaited<ReturnType<typeof runManagedWebServe>> | undefined;
  let handler: (req: IncomingMessage, res: ServerResponse) => void;
  const calls: Array<{
    url?: string;
    headers: IncomingMessage['headers'];
    body: Buffer;
  }> = [];

  // 【補足】各テストの準備:
  //   1. 環境変数 QWEN_SERVER_TOKEN を未設定にする（vi.stubEnv。afterEach の unstubAllEnvs で復元）
  //   2. 一時ディレクトリに Web Shell の index.html とハッシュ付きアセットを置く
  //   3. 署名鍵ファイルを所有者専用権限（0o600）で作成
  //   4. 受信内容を calls に記録し handler に応答を任せる偽の制御プレーン（peer）を起動
  //   5. ゲートウェイ設定ファイル（apiUrl・テナント・アクター・鍵ファイル）を保存
  beforeEach(async () => {
    vi.stubEnv('QWEN_SERVER_TOKEN', undefined);
    calls.length = 0;
    directory = await mkdtemp(join(tmpdir(), 'qwen-managed-gateway-'));
    await mkdir(join(directory, 'assets'));
    await writeFile(
      join(directory, 'index.html'),
      '<html><head></head><body>WebShell</body></html>',
    );
    await writeFile(join(directory, 'assets', 'app-12345678.js'), 'app;');
    keyFile = join(directory, 'operator-signing-key');
    await writeFile(keyFile, signingKey, { mode: 0o600 });
    handler = (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    };
    peer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      calls.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      handler(req, res);
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve));
    const address = peer.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing peer port');
    apiUrl = `http://127.0.0.1:${address.port}`;
    configFile = join(directory, 'gateway.json');
    await saveConfig();
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    peer.closeAllConnections();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  // 【補足】ゲートウェイ設定 JSON を書き出す。extra で項目を上書き/追加して不正設定を作れる。
  function saveConfig(extra: Record<string, unknown> = {}) {
    return writeFile(
      configFile,
      JSON.stringify({
        apiUrl,
        tenantId: 'tenant-a',
        actorId: 'operator-a',
        signingKeyFile: keyFile,
        ...extra,
      }),
    );
  }

  // 【補足】ゲートウェイを起動する。ポート 0 で空きポートを使い、シグナルハンドラーは登録しない
  // （テストプロセスの SIGINT 等を乗っ取らないため）。`Parameters<typeof f>[0]` は関数 f の
  // 第 1 引数の型を取り出す TypeScript のユーティリティ型。
  async function start(
    options: Partial<Parameters<typeof runManagedWebServe>[0]> = {},
  ) {
    gateway = await runManagedWebServe(
      {
        configFile,
        hostname: '127.0.0.1',
        port: 0,
        token: browserToken,
        ...options,
      },
      { webShellDir: directory, installSignalHandlers: false },
    );
    return gateway;
  }

  // 【補足】ブラウザトークン付きでゲートウェイにリクエストするヘルパー（options.headers で上書き可能）。
  function get(path: string, options: RequestInit = {}) {
    return fetch(`${gateway!.url}${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${browserToken}`, ...options.headers },
    });
  }

  // 【補足】index.html とアセットは認証なしで配信され、HTML に managed 用 meta タグが入り、トークンや
  // 署名鍵は埋め込まれないこと。/managed/boot・/capabilities・/health はトークンなし/誤りで 401、
  // 正しいトークンで managed 専用の boot 情報を返す（鍵ファイルパスや鍵は含まない）。
  // これらはゲートウェイ自身が応答し、制御プレーンには 1 件も転送されない（calls が 0 件）。
  it('serves public assets and authenticated Managed-only boot with a short browser token', async () => {
    await start();
    const html = await (await fetch(`${gateway!.url}/`)).text();
    expect(html).toContain('<meta name="qwen-managed-app" content="true">');
    expect(html).not.toContain(browserToken);
    expect(html).not.toContain(signingKey);
    expect(
      await (await fetch(`${gateway!.url}/assets/app-12345678.js`)).text(),
    ).toBe('app;');
    for (const path of ['/managed/boot', '/capabilities', '/health']) {
      expect((await fetch(`${gateway!.url}${path}`)).status).toBe(401);
      expect(
        (await get(path, { headers: { Authorization: 'Bearer wrong' } }))
          .status,
      ).toBe(401);
    }
    const boot = await (await get('/managed/boot')).json();
    expect(boot).toMatchObject({
      mode: 'managed',
      managedOnly: true,
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
    });
    expect(JSON.stringify(boot)).not.toContain(keyFile);
    expect(JSON.stringify(boot)).not.toContain(signingKey);
    expect(await (await get('/capabilities')).json()).toEqual({
      mode: 'managed',
    });
    expect((await get('/health')).ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  // 【補足】通常の `qwen serve` デーモンが持つルート（ファイル読み取り、ワークスペース、セッション、MCP、
  // ACP 等）は、正しいトークンでも、HTML を要求する Accept（SPA へのフォールバック狙い）でも 404 JSON を
  // 返し、制御プレーンにも転送しないことを検証。署名鍵ファイルを読まれる等の情報漏えいを防ぐ。
  it('rejects daemon routes even with a valid browser token and HTML Accept', async () => {
    await start();
    for (const accept of ['application/json', 'text/html']) {
      for (const [method, path] of [
        ['GET', '/file?path=operator-signing-key'],
        ['GET', '/file/bytes?path=operator-signing-key'],
        ['POST', '/workspaces'],
        ['POST', '/workspaces/key-dir/trust/grant'],
        ['GET', '/workspaces/key-dir/file?path=operator-signing-key'],
        ['POST', '/session'],
        ['GET', '/session/id'],
        ['POST', '/session/id/shell'],
        ['POST', '/workspace/settings'],
        ['POST', '/workspace/mcp/initialize'],
        ['POST', '/workspace/mcp/server/restart'],
        ['POST', '/desktop-relay/credential'],
        ['GET', '/acp'],
        ['GET', '/internal/managed-session-store/v1/read'],
        ['GET', '/v1/agents/sessions'],
      ]) {
        const response = await get(path!, {
          method,
          headers: { Accept: accept },
        });
        expect(response.status, `${method} ${path} ${accept}`).toBe(404);
        expect(response.headers.get('Content-Type')).toContain(
          'application/json',
        );
      }
    }
    expect(calls).toHaveLength(0);
  });

  // 【補足】制御プレーンへの中継の検証:
  //   - ボディは 1 バイトも変えずに転送（前後の空白や漢字を含む UTF-8 もそのまま）
  //   - ブラウザが送った X-Qwen-Tenant-Id / X-Qwen-Actor-Id は設定値（tenant-a / operator-a）で上書きされ、
  //     Authorization と X-Qwen-Writer-Token は転送しない（なりすまし・資格情報漏えい防止）
  //   - 署名は「qwen-broker-auth-v1 / メソッド / パス / クエリ / テナント / アクター / タイムスタンプ /
  //     ボディの SHA-256 / Idempotency-Key」を改行で連結した正規化文字列の HMAC-SHA256
  //   - 成果物（artifact）取得では Range と If-Match ヘッダーを保持して転送する
  it('signs exact bytes with the fixed principal and preserves artifact range', async () => {
    await start();
    const path = '/api/agent/web-shell/v1/sessions/create?q=a%2Fb+c';
    const body = ' {"input":"汉字"}\n';
    const response = await get(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'one-command',
        'X-Qwen-Tenant-Id': 'attacker',
        'X-Qwen-Actor-Id': 'administrator',
        'X-Qwen-Writer-Token': 'private-value',
        Origin: gateway!.url,
      },
      body,
    });
    expect(response.status).toBe(200);
    const call = calls[0]!;
    expect(call.body.toString()).toBe(body);
    expect(call.headers['x-qwen-tenant-id']).toBe('tenant-a');
    expect(call.headers['x-qwen-actor-id']).toBe('operator-a');
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers['x-qwen-writer-token']).toBeUndefined();
    const canonical = `qwen-broker-auth-v1\nPOST\n/api/agent/web-shell/v1/sessions/create\nq=a%2Fb+c\ntenant-a\noperator-a\n${call.headers['x-qwen-signature-timestamp']}\n${createHash('sha256').update(body).digest('hex')}\none-command`;
    expect(call.headers['x-qwen-signature']).toBe(
      `v1=${createHmac('sha256', signingKey).update(canonical).digest('hex')}`,
    );
    expect(
      (
        await get('/v1/agents/sessions/s1/artifacts/a1/content', {
          headers: { Range: 'bytes=0-2', 'If-Match': '"revision"' },
        })
      ).status,
    ).toBe(200);
    expect(calls[1]?.headers.range).toBe('bytes=0-2');
    expect(calls[1]?.headers['if-match']).toBe('"revision"');
  });

  // 【補足】SSE（Server-Sent Events）がバッファリングされずに最初のイベントから届くこと、
  // ブラウザ側が AbortController で切断したら上流（制御プレーン）への接続も閉じることを検証。
  it('streams SSE without buffering and closes upstream on browser disconnect', async () => {
    let disconnected = false;
    handler = (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: {"ready":true}\n\n');
      res.once('close', () => {
        disconnected = true;
      });
    };
    await start();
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
    await reader.cancel().catch(() => {});
    await vi.waitFor(() => expect(disconnected).toBe(true));
  });

  // 【補足】0.0.0.0（非ループバック）でも認証付きで動作し、自身の URL と明示許可した Origin
  // （https://managed.example）は 200、それ以外の Origin は 403（CSRF 対策）になること。
  // また /acp への WebSocket アップグレードは受け付けない（upgrade イベントが来たら失敗）ことを検証。
  it('supports authenticated non-loopback HTTP and an explicit TLS ingress origin', async () => {
    await start({
      hostname: '0.0.0.0',
      allowOrigins: ['https://managed.example'],
    });
    const url = gateway!.url.replace('0.0.0.0', '127.0.0.1');
    for (const origin of [url, 'https://managed.example']) {
      const response = await fetch(`${url}/managed/boot`, {
        headers: { Authorization: `Bearer ${browserToken}`, Origin: origin },
      });
      expect(response.status).toBe(200);
    }
    expect(
      (
        await fetch(`${url}/managed/boot`, {
          headers: {
            Authorization: `Bearer ${browserToken}`,
            Origin: 'https://attacker.example',
          },
        })
      ).status,
    ).toBe(403);
    await new Promise<void>((resolve, reject) => {
      const upgrade = request(`${url}/acp`, {
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          Authorization: `Bearer ${browserToken}`,
        },
      });
      upgrade.on('upgrade', () =>
        reject(new Error('Gateway accepted a WebSocket upgrade')),
      );
      upgrade.on('error', () => resolve());
      upgrade.end();
    });
  });

  // 【補足】ターミナルの WebSocket アップグレードを制御プレーンへ転送する検証。パスとクエリ、
  // チケットを含むサブプロトコル（Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.ticket-abc）はそのまま渡し、
  // 101 応答と選択されたサブプロトコル（qwen-ws）をブラウザへ返す。ゲートウェイの Bearer は転送しない。
  it('forwards the terminal upgrade to the control plane with its ticket subprotocol', async () => {
    let peerPath: string | undefined;
    let peerProtocol: string | undefined;
    let peerAuthorization: string | undefined;
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (req, socket) => {
      peerSocket = socket;
      peerPath = req.url;
      peerProtocol = req.headers['sec-websocket-protocol'];
      peerAuthorization = req.headers['authorization'];
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const result = await new Promise<{
      status: number;
      protocol?: string;
    }>((resolve, reject) => {
      const upgrade = request(
        `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
        {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
            Authorization: `Bearer ${browserToken}`,
          },
        },
      );
      upgrade.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve({
          status: res.statusCode ?? 0,
          protocol: res.headers['sec-websocket-protocol'],
        });
      });
      upgrade.on('response', (res) => resolve({ status: res.statusCode ?? 0 }));
      upgrade.on('error', reject);
      upgrade.end();
    });
    expect(result.status).toBe(101);
    expect(result.protocol).toBe('qwen-ws');
    expect(peerPath).toBe(
      '/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1',
    );
    expect(peerProtocol).toBe('qwen-ws, qwen-bearer.ticket-abc');
    // The gateway bearer must not leak to the control-plane upgrade.
    // ゲートウェイの Bearer トークンを制御プレーンへのアップグレードに漏らしてはならない。
    expect(peerAuthorization).toBeUndefined();
    peerSocket?.destroy();
  });

  // 【補足】セッション ID 部分が '.' や '..'（パストラバーサルになり得るドットのみの値）のアップグレードは
  // 制御プレーンに届けずに切断（ステータス 0 = 応答なしで接続終了）し、'tenant.v1' のような通常の
  // ドット入り ID は 101 で転送されることを検証。
  it('rejects dot-only selectors at the standalone gateway while preserving ordinary dotted ids', async () => {
    const peerPaths: string[] = [];
    const peerSockets = new Set<import('node:stream').Duplex>();
    peer.on('upgrade', (_req, socket) => {
      peerSockets.add(socket);
      peerPaths.push(_req.url ?? '');
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
    });
    await start();
    try {
      const statuses: number[] = [];
      for (const selector of ['.', '..', 'tenant.v1']) {
        statuses.push(
          await new Promise<number>((resolve, reject) => {
            const upgrade = request(
              {
                host: new URL(gateway!.url).hostname,
                port: Number(new URL(gateway!.url).port),
                path: `/api/agent/web-shell/v1/sessions/${selector}/terminal?terminalId=t1`,
                headers: {
                  Connection: 'Upgrade',
                  Upgrade: 'websocket',
                  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                  'Sec-WebSocket-Version': '13',
                  'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
                  Authorization: `Bearer ${browserToken}`,
                },
              },
              (res) => {
                res.resume();
                res.once('end', () => resolve(res.statusCode ?? 0));
              },
            );
            upgrade.on('upgrade', (res, socket) => {
              socket.destroy();
              resolve(res.statusCode ?? 0);
            });
            upgrade.on('error', (error: Error) => {
              if (error.message === 'selector probe timed out') reject(error);
              else resolve(0);
            });
            upgrade.on('close', () => resolve(0));
            upgrade.setTimeout(5_000, () =>
              upgrade.destroy(new Error('selector probe timed out')),
            );
            upgrade.end();
          }),
        );
      }
      expect(statuses).toEqual([0, 0, 101]);
      expect(peerPaths).toEqual([
        '/api/agent/web-shell/v1/sessions/tenant.v1/terminal?terminalId=t1',
      ]);
    } finally {
      for (const socket of peerSockets) socket.destroy();
    }
  });

  // 【補足】101 後のトンネルで、ブラウザ → 制御プレーン（browser-to-java）と制御プレーン → ブラウザ
  // （java-to-browser）の双方向にデータが中継されることを検証。
  it('relays distinct post-upgrade payloads in both directions', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    let browserSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.resume();
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => {
        if (chunk.toString().includes('browser-to-java'))
          socket.write('java-to-browser');
      });
    });
    await start();
    try {
      const echoed = await new Promise<string>((resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => {
          browserSocket = socket;
          socket.on('data', (chunk) => {
            if (chunk.toString().includes('java-to-browser'))
              resolve('java-to-browser');
          });
          socket.write('browser-to-java');
        });
        upgrade.on('response', (res) => {
          res.resume();
          reject(new Error(`upgrade refused: ${res.statusCode}`));
        });
        upgrade.on('error', reject);
        upgrade.end();
      });
      expect(echoed).toBe('java-to-browser');
    } finally {
      browserSocket?.destroy();
      peerSocket?.destroy();
    }
  });

  // 【補足】制御プレーンがアップグレードを 401 で拒否した場合、ゲートウェイは 101 を返さず
  // そのステータス（401）をブラウザへ転送することを検証。
  it('forwards the control-plane refusal status instead of completing a 101 relay', async () => {
    handler = (_req, res) => {
      res.writeHead(401);
      res.end();
    };
    await start();
    const status = await new Promise<number>((resolve, reject) => {
      const upgrade = request(
        `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
        {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
            Authorization: `Bearer ${browserToken}`,
          },
        },
      );
      upgrade.on('upgrade', () =>
        reject(new Error('refused ticket was upgraded')),
      );
      upgrade.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      upgrade.on('error', reject);
      upgrade.end();
    });
    expect(status).toBe(401);
  });

  // 【補足】101 後にブラウザ側が RST で突然切断した場合でも、上流のトンネルを破棄し、制御プレーン側に
  // EOF/close が届くこと（半開き接続のまま PTY 等がリークしないこと）を 5 秒以内に確認する。
  it('tears down the upstream tunnel when the browser drops abruptly after the 101', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const clientSocket = await new Promise<import('node:net').Socket>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => resolve(socket));
        upgrade.on('response', (res) =>
          reject(new Error(`upgrade refused: ${res.statusCode}`)),
        );
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    expect(peerSocket).toBeDefined();
    // The control-plane relay reads EOF on its browser leg as 'end' (a full
    // 'close' needs the peer's writable side closed too); either proves the
    // tunnel was torn down rather than left half-open.
    // 制御プレーン側の中継は、ブラウザ側の脚（leg）の EOF を 'end' として読む（完全な 'close' には
    // 相手側の書き込み側も閉じる必要がある）。どちらが来ても、トンネルが半開きのまま放置されず
    // 破棄されたことの証明になる。
    const peerClosed = new Promise<void>((resolve) => {
      peerSocket!.once('close', () => resolve());
      peerSocket!.once('end', () => resolve());
    });
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // An abrupt browser teardown (RST) emits 'close' without 'end'; after the
    // 101 Node has detached the socket from the ClientRequest, so the tunnel
    // must be destroyed explicitly or the control-plane relay never sees EOF
    // and the PTY plus its durable hold leak.
    // ブラウザの突然の切断（RST）は 'end' なしで 'close' を発火させる。101 の後、Node はソケットを
    // ClientRequest から切り離しているため、トンネルは明示的に破棄しなければならない。さもないと
    // 制御プレーン側の中継が EOF を受け取れず、PTY とその永続的な保持（durable hold）がリークする。
    clientSocket.resetAndDestroy();
    await Promise.race([
      peerClosed,
      timeout('upstream tunnel survived an abrupt browser teardown'),
    ]);
    peerSocket?.destroy();
  });

  // 【補足】ターミナルが接続中（アップグレード済みソケットあり）のままゲートウェイを close() しても
  // ハングせず、ブラウザ側ソケットも閉じられることを検証。`.unref()` はタイマーが Node プロセスの
  // 終了を妨げないようにする指定。Promise.race でタイムアウトと競わせて「ハングしない」ことを確かめる。
  it('shutdown destroys an attached terminal instead of hanging', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    peer.on('upgrade', (_req, socket) => {
      peerSocket = socket;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: test-accept\r\n' +
          'Sec-WebSocket-Protocol: qwen-ws\r\n\r\n',
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await start();
    const clientSocket = await new Promise<import('node:stream').Duplex>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('upgrade', (_res, socket) => resolve(socket));
        upgrade.on('response', (res) =>
          reject(new Error(`upgrade refused: ${res.statusCode}`)),
        );
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    const clientClosed = new Promise<void>((resolve) =>
      clientSocket.once('close', () => resolve()),
    );
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // An attached, idle terminal is an upgraded socket closeAllConnections()
    // does not reach; shutdown must destroy it rather than wait on it.
    // 接続中でアイドルなターミナルは、closeAllConnections() が届かないアップグレード済みソケットである。
    // シャットダウンはそれを待つのではなく破棄しなければならない。
    await Promise.race([
      gateway!.close(),
      timeout('gateway close hung with a terminal attached'),
    ]);
    await Promise.race([
      clientClosed,
      timeout('terminal socket survived gateway shutdown'),
    ]);
    peerSocket?.destroy();
  });

  // 【補足】制御プレーンが 101 を返さず保留しているアップグレード処理中にシャットダウンした場合、
  // close() がハングせず、ブラウザ側ソケットを閉じ、遅れて届く 101 をブラウザへ中継しないことを検証。
  it('shutdown tears down an in-flight upgrade whose 101 is withheld', async () => {
    let peerSocket: import('node:stream').Duplex | undefined;
    const peerReceived = new Promise<void>((resolve) => {
      peer.on('upgrade', (_req, socket) => {
        peerSocket = socket;
        socket.resume();
        // Withhold the 101 so the upgrade stays in flight at shutdown.
        // 101 を返さずに保留し、シャットダウン時にアップグレードが処理中のままになるようにする。
        resolve();
      });
    });
    await start();
    const clientSocket = await new Promise<import('node:stream').Duplex>(
      (resolve, reject) => {
        const upgrade = request(
          `${gateway!.url}/api/agent/web-shell/v1/sessions/sess-1/terminal?terminalId=t1&replay=1`,
          {
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version': '13',
              'Sec-WebSocket-Protocol': 'qwen-ws, qwen-bearer.ticket-abc',
              Authorization: `Bearer ${browserToken}`,
            },
          },
        );
        upgrade.on('socket', (socket) => resolve(socket));
        upgrade.on('error', reject);
        upgrade.end();
      },
    );
    let relayed101 = false;
    clientSocket.on('data', (chunk) => {
      if (chunk.toString().includes('101')) relayed101 = true;
    });
    const clientClosed = new Promise<void>((resolve) =>
      clientSocket.once('close', () => resolve()),
    );
    const timeout = (message: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(message)), 5_000).unref(),
      );
    // Ensure the control-plane leg is actually established before shutdown.
    // シャットダウン前に、制御プレーン側の脚が実際に確立していることを確かめる。
    await Promise.race([
      peerReceived,
      timeout('peer never received the upgrade'),
    ]);
    await Promise.race([
      gateway!.close(),
      timeout('gateway close hung with an in-flight upgrade'),
    ]);
    // Shutdown must tear the browser end down rather than wait on the in-flight
    // upgrade, and no late 101 may be relayed to a client that no longer exists.
    // シャットダウンは処理中のアップグレードを待たずにブラウザ側を破棄しなければならず、
    // もう存在しないクライアントへ遅れた 101 を中継してはならない。
    await Promise.race([
      clientClosed,
      timeout('client socket survived gateway shutdown'),
    ]);
    expect(relayed101).toBe(false);
    // The control-plane leg is destroyed by shutdown; drop our reference so the
    // peer server can close cleanly.
    // 制御プレーン側の脚はシャットダウンで破棄される。peer サーバーがきれいに閉じられるよう、
    // こちらの参照も破棄しておく。
    peerSocket?.destroy();
  });

  // 【補足】起動前検証（fail fast）:
  //   - ブラウザトークンが未指定・空・空白のみ、または署名鍵と同じ値（共有された資格情報）なら拒否
  //   - apiUrl がループバック以外・パス付き・クエリ付き、テナント ID に空白、アクター ID が空、
  //     鍵ファイルが相対パス、設定ファイルに鍵そのものを直書き、のいずれも拒否
  //   - 鍵が弱い（短い）場合も拒否
  //   - トークン未指定でも環境変数 QWEN_SERVER_TOKEN があればそれを使って起動できる
  it('fails before listening for invalid configuration or missing, weak, shared credentials', async () => {
    for (const token of [
      undefined,
      '',
      ' \t ',
      signingKey,
      signingKey.trim(),
    ]) {
      await expect(start({ token })).rejects.toThrow(
        'non-empty browser token and an independent signing key',
      );
    }
    for (const values of [
      { apiUrl: 'http://remote.example' },
      { apiUrl: `${apiUrl}/internal` },
      { apiUrl: `${apiUrl}?secret=x` },
      { tenantId: 'bad tenant' },
      { actorId: '' },
      { signingKeyFile: 'relative-key' },
      { signingKey: 'must-not-be-in-config' },
    ]) {
      await saveConfig(values);
      await expect(start()).rejects.toThrow(/Managed Web/u);
    }
    await saveConfig();
    await writeFile(keyFile, 'weak');
    await expect(start()).rejects.toThrow(
      'non-empty browser token and an independent signing key',
    );
    await writeFile(keyFile, signingKey);
    vi.stubEnv('QWEN_SERVER_TOKEN', browserToken);
    await start({ token: undefined });
    expect((await get('/health')).ok).toBe(true);
  });
});
