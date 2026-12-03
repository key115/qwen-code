/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import * as listener from './listener.js';

// 【補足】このファイルの役割: src/bridge/native-host/listener.ts（Native Host のソケット待ち受けと、
// 残骸ソケットの安全な回収）の単体テスト。listener.ts は native-host/index.ts の start() から使われる。
// 実ソケットを使うため、タイムアウトを延長している。
vi.setConfig({ testTimeout: 20_000, hookTimeout: 10_000 });
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

// 【補足】別プロセスに listen させて即終了させ、「誰も待ち受けていないソケットファイル」（残骸）を作る。
// あわせて、そのパスで listen し直すためのサーバー（未 listen）を返す。
function fixture() {
  const root = fs.mkdtempSync('/tmp/qbu-lock-');
  roots.push(root);
  const socketPath = path.join(root, 'bridge.sock');
  const owner = spawnSync(
    process.execPath,
    [
      '-e',
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
      socketPath,
    ],
    { timeout: 10_000 },
  );
  expect(owner.error).toBeUndefined();
  expect(owner.status).toBe(0);
  const server = createServer((socket) => socket.end());
  servers.push(server);
  return {
    socketPath,
    server,
  };
}

// 【補足】ソケットに接続できることを確かめ、すぐ切断する（接続失敗なら once が reject してテスト失敗）。
async function assertConnects(socketPath: string) {
  const socket = connect(socketPath);
  try {
    await once(socket, 'connect');
  } finally {
    socket.destroy();
  }
}

// 【補足】別の VM レルム（runInNewContext の中）で作られた Error は、こちらの Error クラスとは別物なので
// instanceof Error が false になる。isAddressInUse() が instanceof に頼らず code プロパティで
// EADDRINUSE を判定できることを確認する（バンドルや vm 経由のエラーでも誤判定しないため）。
test('recognizes address-in-use errors from another VM realm', () => {
  const error = runInNewContext(
    "Object.assign(new Error('busy'), { code: 'EADDRINUSE' })",
  );
  expect(error instanceof Error).toBe(false);
  expect(listener.isAddressInUse(error)).toBe(true);
});

// 【補足】残骸を消して別サーバー owner に生きた待ち受けをさせた状態で recoverStaleSocketAndListen() を呼ぶと、
// 「生きているソケットは残骸ではない」と判断して false を返し、ソケットファイル（dev/ino）を置き換えず、
// owner への接続も引き続き成功することを確認する（稼働中の Host を乗っ取らない）。
test.skipIf(process.platform === 'win32')(
  'a recovery attempt preserves a live listener',
  async () => {
    const f = fixture();
    fs.unlinkSync(f.socketPath);
    const owner = createServer((socket) => socket.end());
    servers.push(owner);
    await listener.listen(owner, f.socketPath);
    const before = fs.statSync(f.socketPath);
    expect(
      await listener.recoverStaleSocketAndListen(f.server, f.socketPath),
    ).toBe(false);
    expect(fs.statSync(f.socketPath)).toMatchObject({
      dev: before.dev,
      ino: before.ino,
    });
    await assertConnects(f.socketPath);
  },
);
