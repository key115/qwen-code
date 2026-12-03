/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

// 【補足】このファイルの役割: テスト中だけ本物の HTTP サーバーを 127.0.0.1 に立てるヘルパー。
// fetch のモックでは再現しにくい実通信（ヘッダー、リダイレクト、ストリーミングなど）を検証するテストが使う
// （例: src/tools/modelAwareFetch.test.ts、src/utils/oauth-flow.test.ts）。

/**
 * Runs `fn` against a loopback HTTP server bound to an ephemeral port, closing
 * it afterwards. A pre-listen `error` rejects instead of hanging.
 *
 * 日本語
 * 一時ポート（ephemeral port）で待ち受けるループバック HTTP サーバーに対して `fn` を実行し、
 * 終わったらサーバーを閉じる。listen 前に `error` が起きた場合はハングせずに reject する。
 * 【補足】手順:
 *   1. listen(0, ...) のポート 0 は「OS に空きポートを選ばせる」指定。並列テストでもポート衝突しない。
 *   2. 実際に割り当てられたポートを server.address() から取り出し、baseUrl として fn に渡す。
 *   3. fn が成功しても失敗しても finally で close し、サーバーがテスト後に残らないようにする。
 */
export async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}
