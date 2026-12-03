/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireConsentLock,
  openWsSocket,
  ownsRelayProcess,
} from './runtime.js';

// 【補足】このファイルの役割: runtime.ts（デスクトップリレーの本番用の配線: プロセス所有確認・承認ダイアログ用ロック・WebSocket 接続）の
// 単体テスト。モックではなく実際の子プロセス・TCP ポート・ws ライブラリの WebSocketServer を使って振る舞いを確かめる。
//
// 【補足】servers / sockets: テスト中に立てたサーバーと受け付けたソケット。afterEach ですべて破棄・クローズし、
// 偽タイマーも元に戻して、ポートやタイマーが次のテストへ漏れないようにする。
const servers: Server[] = [];
const sockets = new Set<Socket>();

// 【補足】サーバーを 127.0.0.1 の空きポート（0 を指定すると OS が割り当てる）で待ち受けさせ、その ws:// URL を返すヘルパー。
async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.on('connection', (socket) => sockets.add(socket));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP port');
  return `ws://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

describe.skipIf(process.platform === 'win32')('ownsRelayProcess', () => {
  // 【補足】pid が生きているだけでは「自分のリレー」とみなさず、プロセスタイトル（ps で取得）が記録した識別子と一致する場合だけ true になること。
  // pid が別プロセスに再利用された場合に、無関係なプロセスを操作しないための確認。
  it('requires the process title as well as a live pid', async () => {
    const identity = `qwen-relay-test-${process.pid}`;
    const child = spawn(
      process.execPath,
      [
        '-e',
        `process.title=${JSON.stringify(identity)};process.stdout.write('ready');setTimeout(()=>{},30000)`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await once(child.stdout, 'data');
    try {
      expect(ownsRelayProcess(child.pid!, identity)).toBe(true);
      expect(ownsRelayProcess(child.pid!, `${identity}-other`)).toBe(false);
    } finally {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  });
});

describe('openWsSocket', () => {
  // 【補足】acquireConsentLock は「ポートを排他的に listen できたらロック取得」という OS カーネル頼みのミューテックス:
  // 1. 別のサーバーがポートを使用中なら undefined（ロック取得失敗＝安全側）
  // 2. そのサーバーを閉じれば取得でき、解放関数が返る
  // 3. 保持中に再度取得しようとすると undefined
  // 4. 解放後は再び取得できる
  // プロセスがクラッシュしても OS がポートを解放するので、ロックファイルのような残骸が出ない。
  it('excludes another approval until the kernel lock is released and fails closed on port collisions', async () => {
    const occupied = createServer();
    const url = await listen(occupied);
    const port = Number(new URL(url).port);
    expect(await acquireConsentLock(port)).toBeUndefined();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    const release = await acquireConsentLock(port);
    expect(release).toBeTypeOf('function');
    try {
      expect(await acquireConsentLock(port)).toBeUndefined();
    } finally {
      release?.();
    }
    const next = await acquireConsentLock(port);
    try {
      expect(next).toBeTypeOf('function');
    } finally {
      next?.();
    }
  });

  // 【補足】WebSocket へのアップグレードが失敗した場合（403 で拒否 / 応答が無くハンドシェイクがタイムアウト）、
  // open は呼ばれず、close ハンドラが 1006（異常切断）と理由文字列で 1 回呼ばれること。
  // $message は it.each にオブジェクトを渡したときに、そのプロパティ値でテスト名を埋める記法。
  it.each([
    { reject: true, message: 'Unexpected server response: 403' },
    { reject: false, message: 'Opening handshake has timed out' },
  ])(
    'reports an unsuccessful upgrade: $message',
    async ({ reject, message }) => {
      const server = createServer();
      server.on('upgrade', (_request, socket) => {
        if (reject) socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      const url = await listen(server);
      const opened = vi.fn();
      const closed = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          openWsSocket(
            url,
            {},
            {
              open: opened,
              message: vi.fn(),
              close: (code, reason) => resolve({ code, reason }),
            },
          );
        },
      );
      await expect(closed).resolves.toEqual({ code: 1006, reason: message });
      expect(opened).not.toHaveBeenCalled();
    },
  );

  // 【補足】ハートビート監視の検証（setTimeout だけを偽タイマーにして時間を進める）:
  // 1. 接続後 30 秒経過 → デーモン役（peer）が ping を送り、pong が返る（ここで監視タイマーが更新される）
  // 2. ping から 34.999 秒経過時点ではまだ切断されない
  // 3. 35 秒ちょうどで、ping が途絶えたとして 1006 とメッセージ付きで接続を終了する
  // 4. 終了後にタイマーが 1 つも残っていない（リークしない）
  // デーモンが黙って落ちた場合に、リレーがいつまでもコンピューターの操作権を持ち続けないための仕組み。
  it('renews liveness on daemon pings and terminates a silent connection', async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const url = await listen(server);
    const connected = once(wss, 'connection');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finish: (value: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      finish = resolve;
    });
    const ended = vi.fn();
    const opened = new Promise<void>((resolve) => {
      openWsSocket(
        url,
        {},
        {
          open: resolve,
          message: vi.fn(),
          close: (code, reason) => {
            ended();
            finish({ code, reason });
          },
        },
      );
    });
    const [peer] = await connected;
    await opened;
    await vi.advanceTimersByTimeAsync(30_000);
    const pong = once(peer, 'pong');
    peer.ping();
    await pong;
    await vi.advanceTimersByTimeAsync(34_999);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(closed).resolves.toEqual({
      code: 1006,
      reason: 'The daemon stopped sending heartbeat pings.',
    });
    expect(vi.getTimerCount()).toBe(0);
    wss.close();
  });
});
