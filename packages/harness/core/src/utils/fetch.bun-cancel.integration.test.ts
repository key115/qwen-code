/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: fetch.ts（proxiedFetch / withFetchTimeouts。LLM API や MCP サーバーへの
// HTTP 通信の共通入口）を、Node.js ではなく Bun ランタイム上で動かす結合テスト。
// CLI は Bun でバンドル・実行される場合があり、Bun の fetch は Node.js（undici）と内部実装が異なるため、
// 「レスポンス本文（body）のキャンセルが下の HTTP 接続まで確実に閉じるか」を実際に確かめる。
// 仕組み: テストスクリプト文字列を一時ファイルに書き出し、`bun run` で別プロセスとして実行し、
// 標準出力に成功マーカー（cancel-and-discovery-ok:<status>）が出るかで判定する。
// bun コマンドが無い環境では describe.skipIf でテストごとスキップされる。

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する Node.js のユーティリティ。
const execFileAsync = promisify(execFile);
// 【補足】`bun --version` が成功するかで Bun の有無を判定する（同期実行。テスト定義時に 1 回だけ評価）。
const BUN_AVAILABLE =
  spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
// 【補足】ESM では __dirname が無いので、import.meta.url（このファイルの file:// URL）から
// パッケージルート（packages/harness/core）を求める。
const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
// The script runs from a temp dir, so resolve the client from this package.
// require resolves the CJS build; the ESM build sits next to it.
//
// 日本語
// スクリプトは一時ディレクトリから実行されるので、MCP クライアントのパスはこのパッケージ基準で解決しておく。
// require.resolve は CJS ビルドのパスを返すが、ESM ビルド（index.mjs）はその隣にある。
const mcpClientModule = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve('@modelcontextprotocol/client'),
  ),
  'index.mjs',
);

// Exercise the actual fetch module with Bun's native response streams. A mock
// body that ignores AbortSignal cannot reproduce the abort-before-cancel race.
//
// 日本語
// 実際の fetch モジュールを Bun ネイティブのレスポンスストリームで動かす。AbortSignal を無視する
// モックの body では、「キャンセルより先に abort が走る」という競合状態（race）を再現できないため。
describe.skipIf(!BUN_AVAILABLE)('Bun response body cancellation', () => {
  // 【補足】HTTP 200 と 202（MCP の Streamable HTTP で通知への応答に使われる Accepted）の両方で検証する。
  // スクリプト内の手順:
  //   1. /cancel: ヘッダーだけ返して本文を開いたままにするレスポンスを body.cancel() し、
  //      サーバー側で接続が閉じられた（cancelledBodies が増えた）ことを確認する。
  //   2. /complete: 空本文を最後まで読んでから cancel しても問題ないこと。
  //   3. MCP クライアント（StreamableHTTPClientTransport）の fetch に proxiedFetch を使い、
  //      initialize → notifications/initialized → tools/list のツール探索が完了すること。
  //      initialized 通知への応答本文は開きっぱなしにして、クライアントがそれをキャンセルできるかを見る。
  //   4. 未処理の Promise 拒否（unhandledRejection）が 1 件も無いこと。
  // 環境変数のプロキシ設定を空にするのは、ローカルサーバー（127.0.0.1）への通信がプロキシ経由にならないようにするため。
  it.each([200, 202])(
    'cancels HTTP %i bodies and completes MCP tool discovery',
    async (status) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'qoder-bun-cancel-'));
      const script = path.join(dir, 'cancel.ts');
      try {
        await writeFile(script, buildScript(status));
        const { stdout, stderr } = await execFileAsync('bun', ['run', script], {
          cwd: packageRoot,
          timeout: 20_000,
          env: {
            ...process.env,
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            ALL_PROXY: '',
            NO_PROXY: '',
            http_proxy: '',
            https_proxy: '',
            all_proxy: '',
            no_proxy: '',
          },
        });
        expect(stdout).toContain(`cancel-and-discovery-ok:${status}`);
        expect(stderr).toBe('');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】Bun で実行するテストスクリプトのソースコードを文字列として組み立てる。
// テンプレートリテラル内の ${...} はこの時点で埋め込まれる（ステータスコードやモジュールの絶対パス）。
// 文字列の中身は実行時の値なので、ここにはコメントを追加しない（中の // コメントも文字列の一部）。
function buildScript(status: number): string {
  return `
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { proxiedFetch, withFetchTimeouts } from ${JSON.stringify(path.join(packageRoot, 'src/utils/fetch.ts'))};
import { Client, StreamableHTTPClientTransport } from ${JSON.stringify(mcpClientModule)};

const errors = [];
process.on('unhandledRejection', (error) => errors.push(error));
const methods = [];
let cancelledBodies = 0;
const timers = new Set();
function delayedEmptyBody(res) {
  res.writeHead(${status}, { 'content-type': 'application/json', connection: 'close' });
  res.flushHeaders();
  // Keep the body open past cancellation; close it eventually if the client leaks.
  const timer = setTimeout(() => res.end(), 10_000);
  timers.add(timer);
  res.on('close', () => {
    if (!res.writableEnded) cancelledBodies++;
    clearTimeout(timer);
    timers.delete(timer);
  });
}
const server = http.createServer(async (req, res) => {
  if (req.url === '/cancel') return delayedEmptyBody(res);
  if (req.url === '/complete') {
    res.writeHead(${status}, { 'content-length': '0' });
    return res.end();
  }
  if (req.method !== 'POST') {
    res.writeHead(405);
    return res.end();
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const message = JSON.parse(Buffer.concat(chunks).toString());
  methods.push(message.method);
  if (message.method === 'notifications/initialized') return delayedEmptyBody(res);
  const result = message.method === 'initialize'
    ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cancel-regression', version: '1.0' } }
    : { tools: [{ name: 'example', description: 'Regression tool', inputSchema: { type: 'object' } }] };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = 'http://127.0.0.1:' + server.address().port;
const timeouts = { requestTimeoutMs: 5000, bodyIdleTimeoutMs: 5000 };
const client = new Client({ name: 'cancel-regression', version: '1.0' });
async function waitForCancelledBodies(count) {
  for (let i = 0; i < 100 && cancelledBodies < count; i++) await delay(10);
  assert.equal(cancelledBodies, count, 'cancellation must close the underlying HTTP request');
}
try {
  const response = await proxiedFetch(baseUrl + '/cancel', withFetchTimeouts({}, timeouts));
  assert.equal(response.status, ${status});
  assert.ok(response.body);
  await response.body.cancel();
  await waitForCancelledBodies(1);

  const complete = await proxiedFetch(baseUrl + '/complete', withFetchTimeouts({}, timeouts));
  const reader = complete.body.getReader();
  assert.equal((await reader.read()).done, true);
  reader.releaseLock();
  await complete.body.cancel();

  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
    fetch: (input, init) => proxiedFetch(input, withFetchTimeouts(init ?? {}, timeouts)),
  });
  await client.connect(transport);
  const result = await client.listTools();
  assert.deepEqual(result.tools.map(tool => tool.name), ['example']);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  await waitForCancelledBodies(2);
  await delay(20);
  assert.deepEqual(errors, [], 'no unhandled rejection from response cleanup');
  console.log('cancel-and-discovery-ok:${status}');
} finally {
  await client.close();
  for (const timer of timers) clearTimeout(timer);
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
`;
}
