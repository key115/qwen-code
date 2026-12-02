/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, get, request } from 'node:http';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getServeAppLifecycle,
  installServeAppLifecycle,
} from './serve-app-lifecycle.js';

// 【補足】このファイルの役割: packages/cli/src/serve/serve-app-lifecycle.ts の ServeAppLifecycleController
// （Express アプリと HTTP リスナーの「受付開始（admission）→ブート→停止（ドレイン）」を管理する）を、
// 実際の node:http サーバーを 127.0.0.1 のエフェメラルポート（listen(0)）で立てて検証する。
// 本番では server.ts の createServeApp() が installServeAppLifecycle() を呼び、
// run-qwen-serve.ts が bindServer() で listen 前のサーバーを結び付ける。

// 【補足】テスト中に作ったサーバーを記録し、afterEach でまだ listen 中のものだけ close して
// ポートやハンドルのリークを防ぐ。
const servers = new Set<ReturnType<typeof createServer>>();

afterEach(async () => {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    ),
  );
  servers.clear();
});

describe('ServeAppLifecycle', () => {
  // 【補足】受付開始（admission）は「listen 完了」と「ホスト起動完了（startupReady）」の両方が揃ってから。
  // listen 直後はまだブート関数が呼ばれず、markReady() で startupReady を解決した後に 1 回だけ呼ばれることを確認する。
  it('opens boot only after the bound listener and host startup are ready', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    let markReady: (() => void) | undefined;
    const startupReady = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server, { startupReady });
    const boot = vi.fn(async () => undefined);
    lifecycle.setBootStarter(boot);

    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    expect(boot).not.toHaveBeenCalled();
    markReady?.();
    await lifecycle.awaitBootAdmission();
    await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
  });

  // 【補足】不正な使い方の拒否を検証する:
  // (1) 未バインドで awaitBootAdmission() → conversation_runtime_unavailable で reject
  // (2) すでに listen 中のサーバーの bindServer() → 「最初の listen より前に」と例外
  // (3) 1 つのコントローラーへ 2 台目のサーバーを bind → 「1 台だけ」と例外
  // (4) close() 済みのコントローラーへの bind → 例外
  it('rejects unbound, already-listening, and duplicate binding', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    await expect(lifecycle.awaitBootAdmission()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });

    const listening = createServer(app);
    servers.add(listening);
    listening.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => listening.once('listening', resolve));
    expect(() => lifecycle.bindServer(listening)).toThrow(/before its first/);

    const otherApp = express();
    const otherLifecycle = installServeAppLifecycle(otherApp);
    const first = createServer(otherApp);
    const second = createServer(otherApp);
    servers.add(first);
    servers.add(second);
    otherLifecycle.bindServer(first);
    expect(() => otherLifecycle.bindServer(second)).toThrow(/one server/);

    const closedLifecycle = installServeAppLifecycle(express());
    await closedLifecycle.close();
    expect(() => closedLifecycle.bindServer(createServer())).toThrow(
      /before its first listen/,
    );
  });

  // 【補足】埋め込み利用（direct-embed: 外部コードが app を自前のサーバーで動かす形態）で、
  // listen 前にサーバーエラー（ポート使用中など）が起きた場合、ブートは開始されず、
  // close() でアプリ側のドレイン（後片付け）だけは確実に実行されることを確認する。
  it('runs direct-embed cleanup after a pre-listen server error', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const drain = vi.fn(async () => undefined);
    const boot = vi.fn(async () => undefined);
    lifecycle.setAppDrain(drain);
    lifecycle.setBootStarter(boot);
    lifecycle.bindServer(server);

    server.emit('error', new Error('listen failed'));
    await lifecycle.close();

    expect(drain).toHaveBeenCalledOnce();
    expect(boot).not.toHaveBeenCalled();
  });

  // 【補足】close() の完了条件: リスナー停止・アプリのドレイン・ホストのドレインの 3 つすべての完了。
  // 外から解決できる Promise（releaseApp / releaseHost）で各ドレインを保留させ、
  // 1 つ解放しただけでは close() が完了しないことを段階的に確認する。
  it('waits for listener, app, and host drain before completing close', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let releaseApp: (() => void) | undefined;
    let releaseHost: (() => void) | undefined;
    const appDrain = new Promise<void>((resolve) => {
      releaseApp = resolve;
    });
    const hostDrain = new Promise<void>((resolve) => {
      releaseHost = resolve;
    });
    const closed = vi.fn();
    lifecycle.setAppDrain(() => appDrain);
    lifecycle.bindServer(server, { drainHost: () => hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const close = lifecycle.close().then(closed);
    await vi.waitFor(() => expect(server.listening).toBe(false));
    expect(closed).not.toHaveBeenCalled();
    releaseApp?.();
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    releaseHost?.();
    await close;
    expect(closed).toHaveBeenCalledOnce();
  });

  // 【補足】埋め込み側が lifecycle.close() ではなく server.close() を直接呼んだ場合でも、
  // 同じ後片付け（アプリのドレイン）がちょうど 1 回走り、app から同じコントローラーを取得できることを確認する。
  it('uses the same cleanup when the embed closes the server directly', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const drain = vi.fn(async () => undefined);
    lifecycle.setAppDrain(drain);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    server.close();
    await lifecycle.close();
    expect(drain).toHaveBeenCalledOnce();
    expect(getServeAppLifecycle(app)).toBe(lifecycle);
  });

  // 【補足】応答しないまま保留される /hold リクエストを張った状態で、埋め込み側がすでに server.close() した場合でも、
  // lifecycle.close({ timeoutMs: 0 }) が残存接続を強制切断して完了する（ハングしない）ことを確認する。
  it('force-closes active connections when an embed listener is already closing', async () => {
    const app = express();
    let requestStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    app.get('/hold', () => requestStarted?.());
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const client = get(`http://127.0.0.1:${address.port}/hold`);
    client.on('error', () => undefined);
    await started;

    server.close();
    expect(server.listening).toBe(false);
    await lifecycle.close({ timeoutMs: 0 });

    expect(server.listening).toBe(false);
    client.destroy();
  });

  it('force-closes a non-answering upgraded peer when an embed listener is already closing', async () => {
    // waitForClosingListener() is the second force-close call site; only
    // closeListener() had an upgraded-peer pin. The upgrade is accepted raw
    // so no ws server owns the socket and only the tracked-destroy sweep
    // can release it.
    //
    // 日本語
    // waitForClosingListener() は強制切断を行う 2 つ目の呼び出し箇所だが、これまで upgrade 済みピアの
    // 検証（pin）があったのは closeListener() だけだった。ここでは upgrade を生のまま受け付けるので、
    // ソケットを所有する ws サーバーが存在せず、追跡済みソケットを destroy する一掃処理だけがそれを解放できる。
    // 【補足】closeAllConnections() は upgrade で HTTP パーサーから切り離されたソケットには効かないため、
    // コントローラーが 'connection' イベントで追跡しているソケット集合（openSockets）の強制 destroy が必要になる。
    // クライアントは net ソケットで手書きの WebSocket ハンドシェイクを送り、101 応答を受けた時点で接続済みとする。
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    server.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
    });
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const client = await new Promise<NetSocket>((resolve, reject) => {
      const sock = netConnect(address.port, '127.0.0.1', () => {
        sock.write(
          'GET /acp HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      sock.once('data', () => resolve(sock));
      sock.once('error', reject);
    });
    try {
      server.close();
      expect(server.listening).toBe(false);
      await lifecycle.close({ timeoutMs: 0 });
      expect(server.listening).toBe(false);
    } finally {
      client.destroy();
    }
  });

  // 【補足】すでに閉じたソケットは追跡集合から除去され、停止時の強制切断で destroy() が再度呼ばれないことを確認する
  // （閉じたソケットを持ち続けるとメモリリークや二重 destroy になるため）。
  it('prunes closed sockets before the shutdown force-close sweep', async () => {
    const lifecycle = installServeAppLifecycle(express());
    const server = createServer();
    servers.add(server);
    const accepted: NetSocket[] = [];
    server.on('connection', (socket) => accepted.push(socket));
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const connectClient = () =>
      new Promise<NetSocket>((resolve, reject) => {
        const client = netConnect(address.port, '127.0.0.1', () =>
          resolve(client),
        );
        client.once('error', reject);
      });

    const firstClient = await connectClient();
    let secondClient: NetSocket | undefined;
    try {
      await vi.waitFor(() => expect(accepted).toHaveLength(1));
      const closedSocket = accepted[0]!;
      const closed = new Promise<void>((resolve) => {
        closedSocket.once('close', resolve);
      });
      firstClient.destroy();
      await closed;
      const destroyClosed = vi.spyOn(closedSocket, 'destroy');

      // A second live socket keeps the force timer necessary and observable.
      // 2 本目の生きたソケットがあることで、強制切断タイマーが必要な状態になり、その動作を観測できる。
      secondClient = await connectClient();
      await vi.waitFor(() => expect(accepted).toHaveLength(2));
      await lifecycle.close({ timeoutMs: 0 });

      expect(destroyClosed).not.toHaveBeenCalled();
    } finally {
      firstClient.destroy();
      secondClient?.destroy();
      await lifecycle.close({ timeoutMs: 0 }).catch(() => undefined);
    }
  });

  // 【補足】アプリのドレインが同期的に例外を投げても、ホストのドレインとリスナー停止は開始され、
  // close() 自体はその例外で reject されることを確認する（1 つの失敗で他の後片付けを取りこぼさない）。
  it('starts every drain and listener close when one drain throws synchronously', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const hostDrain = vi.fn(async () => undefined);
    lifecycle.setAppDrain(() => {
      throw new Error('app drain failed');
    });
    lifecycle.bindServer(server, { drainHost: hostDrain });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    await expect(lifecycle.close()).rejects.toThrow('app drain failed');
    expect(hostDrain).toHaveBeenCalledOnce();
    expect(server.listening).toBe(false);
  });

  // 【補足】受付開始時の自動ブートが失敗した後（bootPromise がクリアされた後）に、
  // startBoot() による明示的な再試行が受け付けられて成功することを確認する。
  it('tracks an explicit boot retry after the automatic attempt fails', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    const automaticBoot = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('first boot failed'))
      .mockResolvedValue(undefined);
    lifecycle.setBootStarter(automaticBoot);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    await vi.waitFor(() => expect(automaticBoot).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(lifecycle.getBootPromise()).toBeUndefined());

    await expect(lifecycle.startBoot(automaticBoot)).resolves.toBeUndefined();
    expect(automaticBoot).toHaveBeenCalledTimes(2);
  });

  // 【補足】明示的なブート再試行が実行中なら、close() はリスナーを止めた後もそのブート完了を待ってから完了する。
  it('waits for an explicit boot retry before completing close', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let finishBoot: (() => void) | undefined;
    const bootPending = new Promise<void>((resolve) => {
      finishBoot = resolve;
    });
    const boot = vi.fn(() => bootPending);
    const closed = vi.fn();
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const retry = lifecycle.startBoot(boot);
    await vi.waitFor(() => expect(boot).toHaveBeenCalledOnce());
    const close = lifecycle.close().then(closed);
    await vi.waitFor(() => expect(server.listening).toBe(false));
    expect(closed).not.toHaveBeenCalled();
    finishBoot?.();
    await retry;
    await close;
    expect(closed).toHaveBeenCalledOnce();
  });

  // 【補足】close() で受付が封印（seal）された後の startBoot() は、ブート関数を呼ばずに
  // conversation_runtime_unavailable エラーで拒否されることを確認する。
  it('rejects a late boot after shutdown has sealed admission', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    await lifecycle.close();
    const boot = vi.fn(async () => undefined);
    await expect(lifecycle.startBoot(boot)).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });
    expect(boot).not.toHaveBeenCalled();
  });

  // 【補足】ホスト起動（startupReady）の失敗は、内部の詳細メッセージ（'private startup detail'）をそのまま出さず、
  // 構造化エラー（code: conversation_runtime_unavailable, retryable: true）に変換されることを確認する。
  it('maps host startup failure to the structured unavailable error', async () => {
    const app = express();
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    let rejectStartup: ((error: Error) => void) | undefined;
    const startupReady = new Promise<void>((_resolve, reject) => {
      rejectStartup = reject;
    });
    lifecycle.bindServer(server, { startupReady });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));

    const admission = lifecycle.awaitBootAdmission();
    rejectStartup?.(new Error('private startup detail'));

    await expect(admission).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
  });

  // 【補足】WebSocket 等の転送層が upgrade を引き受けていない間は、upgrade 要求が Node の既定動作どおり
  // 通常のリクエストハンドラーにフォールスルーし、404 が返ることを確認する。
  // コントローラーが 'upgrade' リスナーを登録してしまうとこの既定動作が抑止され、応答が返らなくなる。
  it('keeps the request-handler fall-through for upgrades while no transport owns them', async () => {
    const app = express();
    app.use((_req, res) => {
      res.status(404).type('text/plain').send('Not Found');
    });
    const lifecycle = installServeAppLifecycle(app);
    const server = createServer(app);
    servers.add(server);
    lifecycle.bindServer(server);
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };

    const req = request({
      host: '127.0.0.1',
      port,
      path: '/acp',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
      },
    });
    const response = new Promise<number>((resolve, reject) => {
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Error('upgrade emitted instead of request fall-through'));
      });
      req.on('error', reject);
    });
    req.end();
    // A suppressed fall-through parks the upgrade with no response at all;
    // report that cause explicitly instead of burning the test timeout.
    // フォールスルーが抑止されると、upgrade 要求は何の応答もないまま放置される。
    // テストのタイムアウトまで待つのではなく、その原因を明示的に報告する。
    // 【補足】Promise.race で 2 秒の上限付き待機にしている。
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              'upgrade request got no response; request-handler fall-through suppressed',
            ),
          ),
        2_000,
      );
    });
    try {
      const status = await Promise.race([response, bounded]);
      expect(status).toBe(404);
    } finally {
      clearTimeout(timer);
      req.destroy();
    }
    await lifecycle.close();
  });
});
