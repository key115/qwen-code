/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: fetch.ts の withFetchTimeouts で指定したタイムアウトが、Bun ランタイムの
// ネイティブなアイドルタイムアウト（無通信が続くと接続を切る。既定は約 5 分）より長くても守られることを、
// 実際に Bun で実行して確かめる結合テスト。LLM は応答の最初のトークンを返すまで長く黙ることがあるため、
// Bun の既定制限で途中切断されると、ユーザーには原因不明のタイムアウトに見えてしまう。
// テストスクリプトを一時ファイルに書いて `bun run` し、'managed-timeouts-ok' が出力されれば合格。

const execFileAsync = promisify(execFile);
// 【補足】bun コマンドが使えるか（使えなければ describe.skipIf でスキップ）。
const BUN_AVAILABLE =
  spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const fetchModule = path.join(packageRoot, 'src/utils/fetch.ts');

// Bun's native idle limit is not observable through a mocked fetch, so this
// runs the real module under Bun against a server that stays silent past it.
//
// 日本語
// Bun ネイティブのアイドル制限はモックした fetch では観測できないので、本物のモジュールを Bun で動かし、
// その制限を超えて黙り続けるサーバーに対して通信する。
describe.skipIf(!BUN_AVAILABLE)('Bun native idle timeout', () => {
  // 【補足】スクリプト内では、サーバーが 12 秒後にやっと応答する（/headers はヘッダーも遅らせ、
  // /body はヘッダーだけ先に返して本文を遅らせる）。5 つのリクエストを並行に投げる:
  //   [0] 素の fetch（対照実験）: Bun のアイドル制限で TimeoutError になるべき
  //       ＝ 制限が実際に働く環境でテストしていることの証明。
  //   [1]〜[4] proxiedFetch + withFetchTimeouts: 20 秒の期限や、ストリーミング要求の形
  //       （本文アイドル無効 bodyIdleTimeoutMs: 0 など）では、制限を超えても最後まで応答を受け取れるべき。
  // 最後の引数 30_000 は、この it 自体のタイムアウト（ミリ秒）。
  it('honors declared deadlines beyond the native idle limit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'qoder-bun-timeout-'));
    try {
      const script = path.join(dir, 'timeout.ts');
      await writeFile(
        script,
        `
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { proxiedFetch, withFetchTimeouts } from ${JSON.stringify(fetchModule)};

const REPLY = 'data: done\\n\\n';
const server = http.createServer((req, res) => {
  if (req.url === '/body') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  }
  const timer = setTimeout(() => res.end(REPLY), 12000);
  res.on('close', () => clearTimeout(timer));
});
server.timeout = 0;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port;
const controller = new AbortController();
const outerTimer = setTimeout(() => controller.abort(), 20000);
const managed = (route, timeouts) =>
  proxiedFetch(url + route, withFetchTimeouts({ signal: controller.signal }, timeouts))
    .then((response) => response.text());
try {
  const results = await Promise.allSettled([
    fetch(url + '/headers', { signal: controller.signal }).then((r) => r.text()),
    managed('/headers', { requestTimeoutMs: 20000, bodyIdleTimeoutMs: 20000 }),
    managed('/body', { requestTimeoutMs: 20000, bodyIdleTimeoutMs: 20000 }),
    // The shapes a streaming model request sends: body idle disabled, with the
    // response-header deadline either absent or following the first-payload budget.
    managed('/body', { connectTimeoutMs: 3000, bodyIdleTimeoutMs: 0 }),
    managed('/headers', { connectTimeoutMs: 3000, requestTimeoutMs: 20000, bodyIdleTimeoutMs: 0 }),
  ]);
  assert.equal(controller.signal.aborted, false);
  assert.equal(results[0].status, 'rejected', 'control must exercise native idle expiry');
  assert.equal(results[0].reason.name, 'TimeoutError');
  assert.deepEqual(
    results.slice(1),
    Array.from({ length: 4 }, () => ({ status: 'fulfilled', value: REPLY })),
  );
  console.log('managed-timeouts-ok');
} finally {
  clearTimeout(outerTimer);
  server.closeAllConnections();
  server.close();
}
`,
      );
      const { stdout } = await execFileAsync('bun', ['run', script], {
        cwd: packageRoot,
        timeout: 25_000,
        env: {
          ...process.env,
          // Scales the five-minute native limit down; its coarse timer fires
          // within about eight seconds, which the control request proves.
          // （訳）5 分のネイティブ制限を縮小する。タイマーの粒度が粗いので約 8 秒以内に発火し、
          // そのことは対照用のリクエスト（素の fetch）で確かめられる。
          BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1',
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
      expect(stdout).toContain('managed-timeouts-ok');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
