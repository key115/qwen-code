/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「古い（stale）Unix ドメインソケットファイル」をテスト用に作るヘルパー。
// プロセスがクラッシュすると、ソケットファイルだけがディスクに残り、誰も listen していない状態になる。
// IPC 層（packages/core/src/ipc/uds-client.ts、uds-inbox.ts など）がこの残骸を正しく検出・掃除できるかを
// packages/core/src/ipc/uds-client.test.ts、uds-inbox.test.ts、uds-inbox-sweep-liveness.test.ts で検証するために使う。

import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';

// 【補足】一時ソケット名の重複を避けるための連番（モジュール内で共有されるカウンタ）。
let staleSocketSequence = 0;

// 【補足】socketPath に「listen されていないソケットファイル」を残す。手順:
// 1. 同じディレクトリに一時名 `.stale-N` でサーバーを listen し、本物のソケットファイルを作る。
// 2. そのファイルを fs.rename で socketPath に移動する（サーバーは元のパス名で listen しているつもりのまま）。
// 3. finally でサーバーを close する。close 時に Node.js が消そうとするのは元の `.stale-N` なので、
//    移動先の socketPath のファイルは残り、接続しても誰も応答しない「古いソケット」になる。
// listen は callback 形式の API なので、new Promise で包んで await できるようにしている。

export async function leaveStaleSocket(socketPath: string): Promise<void> {
  const livePath = path.join(
    path.dirname(socketPath),
    `.stale-${staleSocketSequence++}`,
  );
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(livePath, resolve);
  });
  try {
    await fs.rename(livePath, socketPath);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
