/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isLocalIpcPath,
  PeerSendError,
  probePeerSocketVerdict,
  sendPeerFrame,
} from '../../../src/peer/client.js';
import {
  buildAuthLine,
  buildUserFrame,
  MAX_FRAME_CHARS,
} from '../../../src/peer/frames.js';
import { MAX_CONCURRENT_SENDS } from '../../../src/peer/client.js';
import { makeTempRoot, noUnixSockets } from './helpers.js';

// 【補足】このファイルの役割: src/peer/client.ts（peer の送信側）のテスト。
// sendPeerFrame は相手セッションの UNIX ドメインソケットへ接続し、「認証行（任意）＋ JSON フレーム 1 行」を
// 書いて、相手が接続を閉じたら完了とする。probePeerSocketVerdict はソケットの生死を 'alive' / 'dead' / 'unknown' で判定する。
// 検証項目: パスの妥当性判定、送信内容の形式、タイムアウト・宛先なし・巨大フレームのエラー種別、
// 同時送信数の上限（MAX_CONCURRENT_SENDS = 64）を超えた送信は接続せずに即座に拒否されること。
// PeerSendError の code は Node のエラーコード風（ETIMEDOUT/ENOENT/EMSGSIZE/EBUSY）、
// local は「相手に届く前に自プロセス側で拒否したか」を表す。

// 【補足】ローカルの絶対パスだけを IPC パスとして認める。相対パス、`//server/share` のような
// ネットワーク（UNC）パス、NUL 文字を含むパス、空文字は拒否する（意図しない場所への接続を防ぐ）。
describe('isLocalIpcPath', () => {
  it.runIf(process.platform !== 'win32')(
    'accepts only absolute local paths',
    () => {
      expect(isLocalIpcPath('/run/user/1000/qwen-socks/1.sock')).toBe(true);
      expect(isLocalIpcPath('relative.sock')).toBe(false);
      expect(isLocalIpcPath('//server/share/1.sock')).toBe(false);
      expect(isLocalIpcPath('/tmp/a\0b')).toBe(false);
      expect(isLocalIpcPath('')).toBe(false);
    },
  );
});

describe.skipIf(noUnixSockets)('sendPeerFrame and probePeerSocket', () => {
  let root: string;
  const servers: net.Server[] = [];

  beforeEach(() => {
    root = makeTempRoot();
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function listen(
    name: string,
    onConnection: (socket: net.Socket) => void,
  ): Promise<string> {
    const socketPath = path.join(root, name);
    const server = net.createServer({ allowHalfOpen: true }, onConnection);
    servers.push(server);
    return new Promise((resolve) =>
      server.listen(socketPath, () => resolve(socketPath)),
    );
  }

  // 【補足】認証行とフレームが 1 回の書き込み（最初のチャンク）にまとめて届くこと。分割されると
  // 受信側が認証行だけを読んだ時点で判断を誤るおそれがあるため、まとめて送ることを固定している。
  it('writes the auth line and the frame together, and resolves when the peer closes', async () => {
    const chunks: string[] = [];
    const socketPath = await listen('peer.sock', (socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => chunks.push(chunk));
      socket.on('end', () => socket.end());
    });
    const frame = buildUserFrame({ content: 'hello' });

    await sendPeerFrame(socketPath, frame, { authToken: 'secret' });

    expect(chunks[0]).toBe(
      `${buildAuthLine('secret')}${JSON.stringify(frame)}\n`,
    );
  });

  it('leaves the auth line off when there is no token to present', async () => {
    let received = '';
    const socketPath = await listen('open.sock', (socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        received += chunk;
      });
      socket.on('end', () => socket.end());
    });
    const frame = buildUserFrame({ content: 'hello' });
    await sendPeerFrame(socketPath, frame);
    expect(received).toBe(`${JSON.stringify(frame)}\n`);
  });

  it('times out on a peer that accepts and never closes', async () => {
    const socketPath = await listen('stuck.sock', () => {});
    await expect(
      sendPeerFrame(socketPath, buildUserFrame({ content: 'x' }), {
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ name: 'PeerSendError', code: 'ETIMEDOUT' });
  });

  // 【補足】3 つのエラー経路を確認する:
  // 1. 存在しないソケット → ENOENT（実際に接続を試みた結果なので local: false）。
  // 2. MAX_FRAME_CHARS を超えるフレーム → 接続する前に EMSGSIZE で拒否。
  // 3. 相対パス → PeerSendError だが code は付かない（isLocalIpcPath で弾かれる）。
  it('reports a missing address, and refuses an oversized frame without dialing', async () => {
    const missing = path.join(root, 'missing.sock');
    await expect(
      sendPeerFrame(missing, buildUserFrame({ content: 'x' })),
    ).rejects.toMatchObject({ code: 'ENOENT', local: false });
    await expect(
      sendPeerFrame(
        missing,
        buildUserFrame({ content: 'x'.repeat(MAX_FRAME_CHARS) }),
      ),
    ).rejects.toMatchObject({ code: 'EMSGSIZE' });
    const relative = sendPeerFrame(
      'relative.sock',
      buildUserFrame({ content: 'x' }),
    );
    await expect(relative).rejects.toBeInstanceOf(PeerSendError);
    await expect(relative).rejects.toMatchObject({ code: undefined });
  });

  // 【補足】待ち受けがあれば 'alive'、ファイルが無ければ 'dead'、接続を試みない不正パスは 'unknown'
  // （生死を判断できない）。'unknown' を 'dead' と区別するのは、判断できないものを死んだと見なして
  // 登録簿から消すなどの誤操作を避けるため【推測】。
  it('tells a listener from nothing, and establishes nothing about a path it will not dial', async () => {
    const socketPath = await listen('alive.sock', (socket) => socket.end());
    expect(await probePeerSocketVerdict(socketPath)).toBe('alive');
    expect(await probePeerSocketVerdict(path.join(root, 'missing.sock'))).toBe(
      'dead',
    );
    expect(await probePeerSocketVerdict('relative.sock')).toBe('unknown');
  });

  it.runIf(process.platform === 'linux')(
    'reads a file nothing listens on as dead',
    async () => {
      const stale = path.join(root, 'stale.sock');
      fs.writeFileSync(stale, '');
      expect(await probePeerSocketVerdict(stale)).toBe('dead');
    },
  );
});

// 【補足】同時送信数の上限テスト。手順:
// 1. 接続を受け付けるだけで何も返さない「ブラックホール」サーバーを立てる。
// 2. 上限数（MAX_CONCURRENT_SENDS）の送信を同時に開始し、すべてが接続済みで保留されるまで vi.waitFor で待つ。
// 3. 上限を超えた 1 件は、宛先に接続すらせず EBUSY で即座（1 秒未満）に拒否されることを確認する。
// 4. 保留中の接続を destroy して送信群を終わらせ、後片付けする。
// 上限が無いと、応答しない相手に大量の接続（ファイルディスクリプタ）を消費させられてしまう。
describe.skipIf(noUnixSockets)('the concurrent send ceiling', () => {
  it('refuses the send past it locally, before dialing anything', async () => {
    const root = makeTempRoot();
    const socketPath = path.join(root, 'blackhole.sock');
    const held: net.Socket[] = [];
    const blackhole = net.createServer({ allowHalfOpen: true }, (socket) => {
      held.push(socket);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => blackhole.listen(socketPath, resolve));
    try {
      const inFlight = Array.from({ length: MAX_CONCURRENT_SENDS }, () =>
        sendPeerFrame(socketPath, buildUserFrame({ content: 'x' }), {
          timeoutMs: 20_000,
        }).catch((error: unknown) => error),
      );
      await vi.waitFor(() => expect(held).toHaveLength(MAX_CONCURRENT_SENDS));

      // A path nothing listens on: past the ceiling it is never dialed, so
      // the answer is the local refusal and not ENOENT.
      // 誰も待ち受けていないパス。上限を超えた送信はそもそも接続を試みないので、
      // 返る答えは ENOENT ではなくローカルでの拒否（EBUSY, local: true）になる。
      const started = Date.now();
      const refused = await sendPeerFrame(
        path.join(root, 'never-dialed.sock'),
        buildUserFrame({ content: 'y' }),
      ).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        name: 'PeerSendError',
        code: 'EBUSY',
        local: true,
      });
      expect(Date.now() - started).toBeLessThan(1_000);

      for (const socket of held) socket.destroy();
      await Promise.all(inFlight);
    } finally {
      blackhole.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
