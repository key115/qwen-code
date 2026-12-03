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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: fetch.ts のプロキシ対応（setGlobalProxy / clearGlobalProxy /
// createRequestScopedDispatcher / proxiedFetch）を、Bun ランタイム上で実際のローカル HTTP(S) サーバーと
// プロキシサーバーを立てて検証する結合テスト。Bun では Node.js の undici のディスパッチャーではなく、
// Bun ネイティブの fetch の proxy オプションで通信をプロキシ経由にするため、その経路を本物で確認する。
// 流れ:
//   1. buildBunProxyIntegrationScript() でシナリオ群を含む TS スクリプトを生成し、一時ファイルに書く。
//   2. runBunScript() で `bun run` を実行する。スクリプトは結果を RESULT_PREFIX 付きの JSON 1 行で出力する。
//   3. parseBunProxyResult() でその行を取り出し、vitest 側で各シナリオの期待値を検証する。
// 企業ネットワークなどプロキシ必須の環境で LLM API に接続できるかに直結する機能。

const execFileAsync = promisify(execFile);
// 【補足】Bun スクリプトが結果 JSON を出力する行の目印（他のログ行と区別するため）。
const RESULT_PREFIX = 'BUN_PROXY_INTEGRATION_RESULT:';
// 【補足】プロキシ URL に埋め込んだ user:pass を Base64 化した Proxy-Authorization ヘッダーの期待値。
const BASIC_PROXY_AUTH = 'Basic dXNlcjpwYXNz';
const BUN_AVAILABLE =
  spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
// 【補足】HTTPS プロキシのシナリオには自己署名証明書が必要。openssl が無ければそのシナリオだけ省く。
const OPENSSL_AVAILABLE =
  spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

// 【補足】HTTPS プロキシ用に生成した証明書と秘密鍵のファイルパス。
interface HttpsProxyCert {
  certPath: string;
  keyPath: string;
}

// 【補足】Bun スクリプトが出力する結果 JSON の型。各シナリオの観測値を持つ。
// proxyHits / targetHits = プロキシサーバー / 宛先サーバーが受けたリクエスト数。
// 「プロキシ経由なら proxyHits が増え targetHits は 0（宛先にはプロキシが代わりに応答）」のように、
// どちらに届いたかで経路を判定する。
//   httpProxy:           HTTP プロキシ経由の通常リクエスト（認証ヘッダー・パス・クエリが保たれるか）
//   sseProxy:            SSE（Server-Sent Events。LLM のストリーミング応答形式）がプロキシ経由で届くか
//   noProxy:             NO_PROXY に一致する宛先はプロキシを迂回して直接届くか
//   requestScopedUpload: リクエスト単位のディスパッチャーでバイナリ本文が壊れず送れるか（経由／迂回の両方）
//   proxyReenable:       プロキシ設定 → 解除 → 別プロキシで再設定、が正しく切り替わるか
//   httpsProxy:          https:// のプロキシ（プロキシ自体と TLS 接続）が使えるか（openssl がある場合のみ）
interface BunProxyIntegrationResult {
  bunVersion: string;
  httpProxy: {
    status: number;
    text: string;
    proxyUrl: string | undefined;
    proxyAuthorization: string | undefined;
    targetHits: number;
  };
  sseProxy: {
    status: number;
    text: string;
    contentType: string | undefined;
    proxyHits: number;
    targetHits: number;
  };
  noProxy: {
    status: number;
    text: string;
    proxyHits: number;
    targetHits: number;
  };
  requestScopedUpload: {
    proxied: {
      status: number;
      proxyHits: number;
      targetHits: number;
      targetBodyHex: string;
    };
    bypassed: {
      status: number;
      proxyHits: number;
      targetHits: number;
      targetBodyHex: string;
    };
  };
  proxyReenable: {
    firstText: string;
    directText: string;
    secondText: string;
    firstProxyHits: number;
    secondProxyHits: number;
    targetHits: number;
  };
  httpsProxy?: {
    status: number;
    text: string;
    proxyUrl: string | undefined;
    targetHits: number;
  };
}

describe.skipIf(!BUN_AVAILABLE)('proxiedFetch Bun native proxy integration', () => {
  // 【補足】全シナリオを 1 回の Bun プロセスで実行し、結果をまとめて検証する（Bun 起動コストを 1 回にするため）。
  // 期待値のポイント:
  //   - httpProxy: プロキシが代理応答するので targetHits は 0、プロキシに届いた URL にパスとクエリが残る。
  //   - requestScopedUpload: 0x00〜0xff を含むバイト列が 16 進表現で完全一致（文字コード変換で壊れていない）。
  //     迂回側では proxyHits が増えず（1 のまま）targetHits だけ増える。
  //   - proxyReenable: 1 本目のプロキシ → 直接 → 2 本目のプロキシ、と応答本文が切り替わる。
  //   - httpsProxy: 証明書を作れなかった環境では結果自体が undefined。
  // 最後の 60_000 はこの it のタイムアウト（ミリ秒）。
  it('routes Bun HTTP proxy traffic through native fetch proxy support', async () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const packageRoot = path.resolve(currentDir, '../..');
    const tmpRoot = await mkdtemp(path.join(tmpdir(), 'test-bun-proxy-'));
    const cert = await createHttpsProxyCert(tmpRoot);
    const scriptPath = path.join(tmpRoot, 'bun-proxy-integration.ts');

    try {
      await writeFile(
        scriptPath,
        buildBunProxyIntegrationScript({
          fetchModuleUrl: pathToFileURL(
            path.join(packageRoot, 'src/utils/fetch.ts'),
          ).href,
          cert,
        }),
        'utf8',
      );

      const { stdout } = await runBunScript(scriptPath, packageRoot);
      const result = parseBunProxyResult(stdout);

      expect(result.bunVersion).toMatch(/\d+\.\d+\.\d+/);
      expect(result.httpProxy).toMatchObject({
        status: 200,
        text: 'via-http-proxy',
        proxyAuthorization: BASIC_PROXY_AUTH,
        targetHits: 0,
      });
      expect(result.httpProxy.proxyUrl).toContain('/path?q=1');

      expect(result.sseProxy).toMatchObject({
        status: 200,
        text: 'data: one\n\ndata: two\n\n',
        proxyHits: 1,
        targetHits: 0,
      });
      expect(result.sseProxy.contentType).toContain('text/event-stream');

      expect(result.noProxy).toEqual({
        status: 200,
        text: 'target-bypass',
        proxyHits: 0,
        targetHits: 1,
      });

      expect(result.requestScopedUpload).toEqual({
        proxied: {
          status: 200,
          proxyHits: 1,
          targetHits: 1,
          targetBodyHex: '0001027f80feff',
        },
        bypassed: {
          status: 200,
          proxyHits: 1,
          targetHits: 2,
          targetBodyHex: '0304058182fd',
        },
      });

      expect(result.proxyReenable).toEqual({
        firstText: 'via-first-proxy',
        directText: 'target-direct',
        secondText: 'via-second-proxy',
        firstProxyHits: 1,
        secondProxyHits: 1,
        targetHits: 1,
      });

      if (cert) {
        expect(result.httpsProxy).toMatchObject({
          status: 200,
          text: 'via-https-proxy',
          targetHits: 0,
        });
        expect(result.httpsProxy?.proxyUrl).toContain('/secure-proxy');
      } else {
        expect(result.httpsProxy).toBeUndefined();
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

// 【補足】Bun でスクリプトを実行する。ホストのプロキシ環境変数を空にして、テスト外の設定が混ざらないようにする。
// 失敗時は stdout / stderr をエラーメッセージに含め、元のエラーを cause に入れて原因を追いやすくする。
async function runBunScript(
  scriptPath: string,
  packageRoot: string,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync('bun', ['run', scriptPath], {
      cwd: packageRoot,
      timeout: 45_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        NO_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        no_proxy: '',
      },
    });
  } catch (error) {
    const failed = error as Error & { stdout?: string; stderr?: string };
    throw new Error(
      [
        failed.message,
        failed.stdout ? `stdout:\n${failed.stdout}` : undefined,
        failed.stderr ? `stderr:\n${failed.stderr}` : undefined,
      ]
        .filter(Boolean)
        .join('\n'),
      { cause: error },
    );
  }
}

// 【補足】openssl で 127.0.0.1 / localhost 用の自己署名証明書（有効期限 1 日）を一時ディレクトリに作る。
// openssl が無い・失敗した場合は undefined を返し、HTTPS プロキシのシナリオは実行されない。
async function createHttpsProxyCert(
  tmpRoot: string,
): Promise<HttpsProxyCert | undefined> {
  if (!OPENSSL_AVAILABLE) return undefined;

  const keyPath = path.join(tmpRoot, 'proxy-key.pem');
  const certPath = path.join(tmpRoot, 'proxy-cert.pem');
  try {
    await execFileAsync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
        '-days',
        '1',
      ],
      { timeout: 10_000 },
    );
    return { keyPath, certPath };
  } catch {
    return undefined;
  }
}

// 【補足】標準出力の中から RESULT_PREFIX で始まる行を探し、その後ろの JSON を結果として解析する。
function parseBunProxyResult(stdout: string): BunProxyIntegrationResult {
  const resultLine = stdout
    .split(/\r?\n/)
    .find((line) => line.startsWith(RESULT_PREFIX));
  if (!resultLine) {
    throw new Error(`Bun proxy integration did not emit a result:\n${stdout}`);
  }
  return JSON.parse(
    resultLine.slice(RESULT_PREFIX.length),
  ) as BunProxyIntegrationResult;
}

// 【補足】Bun で実行するシナリオスクリプトのソースを文字列で生成する。fetch.ts を file:// URL で直接 import し、
// テスト用のリセット関数（_resetProxyForTesting 等）でシナリオ間の状態をクリアしながら順に実行する。
// テンプレートリテラルの中身は実行時の文字列値なので、内部にはコメントを追加しない。
function buildBunProxyIntegrationScript(params: {
  fetchModuleUrl: string;
  cert: HttpsProxyCert | undefined;
}): string {
  return `import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { request as undiciRequest } from 'undici/index.js';
import {
  clearGlobalProxy,
  createRequestScopedDispatcher,
  proxiedFetch,
  setGlobalProxy,
  withFetchTimeouts,
  _resetBunRuntimeCacheForTesting,
  _resetProxyForTesting,
} from ${JSON.stringify(params.fetchModuleUrl)};

const RESULT_PREFIX = ${JSON.stringify(RESULT_PREFIX)};
const certPath = ${JSON.stringify(params.cert?.certPath ?? '')};
const keyPath = ${JSON.stringify(params.cert?.keyPath ?? '')};

const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

const closeServer = (server) =>
  new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

async function runHttpProxyScenario() {
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let proxyRequest;
  const target = http.createServer((_req, res) => {
    targetHits++;
    res.end('target-direct');
  });
  const proxy = http.createServer((req, res) => {
    proxyRequest = {
      url: req.url,
      authorization: req.headers['proxy-authorization'],
    };
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('via-http-proxy');
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    setGlobalProxy('http://user:pass@127.0.0.1:' + proxyPort);
    const response = await proxiedFetch(
      'http://127.0.0.1:' + targetPort + '/path?q=1',
      withFetchTimeouts(
        { method: 'GET' },
        { requestTimeoutMs: 5000 },
      ),
    );
    return {
      status: response.status,
      text: await response.text(),
      proxyUrl: proxyRequest?.url,
      proxyAuthorization: proxyRequest?.authorization,
      targetHits,
    };
  } finally {
    _resetProxyForTesting();
    await closeServer(proxy);
    await closeServer(target);
  }
}

async function runSseProxyScenario() {
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let proxyHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits++;
    res.end('target-direct');
  });
  const proxy = http.createServer((_req, res) => {
    proxyHits++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: one\\n\\n');
    setTimeout(() => res.end('data: two\\n\\n'), 10);
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    setGlobalProxy('http://127.0.0.1:' + proxyPort);
    const response = await proxiedFetch(
      'http://127.0.0.1:' + targetPort + '/sse',
      withFetchTimeouts(
        { method: 'GET', headers: { Accept: 'text/event-stream' } },
        { requestTimeoutMs: 5000 },
      ),
    );
    return {
      status: response.status,
      text: await response.text(),
      contentType: response.headers.get('content-type') ?? undefined,
      proxyHits,
      targetHits,
    };
  } finally {
    _resetProxyForTesting();
    await closeServer(proxy);
    await closeServer(target);
  }
}

async function runNoProxyScenario() {
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let proxyHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits++;
    res.end('target-bypass');
  });
  const proxy = http.createServer((_req, res) => {
    proxyHits++;
    res.end('unexpected-proxy');
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  const previousNoProxy = process.env.NO_PROXY;
  try {
    process.env.NO_PROXY = '127.0.0.1';
    setGlobalProxy('http://127.0.0.1:' + proxyPort);
    const response = await proxiedFetch(
      'http://127.0.0.1:' + targetPort + '/bypass',
      withFetchTimeouts(
        { method: 'GET' },
        { requestTimeoutMs: 5000 },
      ),
    );
    return {
      status: response.status,
      text: await response.text(),
      proxyHits,
      targetHits,
    };
  } finally {
    if (previousNoProxy === undefined) {
      delete process.env.NO_PROXY;
    } else {
      process.env.NO_PROXY = previousNoProxy;
    }
    _resetProxyForTesting();
    await closeServer(proxy);
    await closeServer(target);
  }
}

async function runRequestScopedUploadScenario() {
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let proxyHits = 0;
  const targetBodies = [];
  const target = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    targetHits++;
    targetBodies.push(Buffer.concat(chunks).toString('hex'));
    res.setHeader('connection', 'close');
    res.end('target-upload');
  });
  const proxy = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  proxy.on('connect', (req, client, head) => {
    const separator = req.url.lastIndexOf(':');
    const host = req.url.slice(0, separator);
    const port = Number(req.url.slice(separator + 1));
    const upstream = net.connect(
      port,
      host.endsWith('.invalid') ? '127.0.0.1' : host,
      () => {
        proxyHits++;
        client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
        if (head.length > 0) upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      },
    );
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  const previousNoProxy = process.env.NO_PROXY;
  try {
    const proxiedUrl = 'http://artifact-upload.invalid:' + targetPort + '/artifact';
    const directUrl = 'http://127.0.0.1:' + targetPort + '/artifact';
    const timeouts = {
      connectTimeoutMs: 5000,
      headersTimeoutMs: 5000,
      bodyTimeoutMs: 5000,
    };
    setGlobalProxy('http://127.0.0.1:' + proxyPort);
    const proxiedDispatcher = createRequestScopedDispatcher(
      new URL(proxiedUrl),
      timeouts,
    );
    let proxiedStatus;
    try {
      const response = await undiciRequest(proxiedUrl, {
        method: 'PUT',
        body: Readable.from([Buffer.from([0, 1, 2]), Buffer.from([127, 128, 254, 255])]),
        dispatcher: proxiedDispatcher,
      });
      proxiedStatus = response.statusCode;
      await response.body.dump();
    } finally {
      await proxiedDispatcher.close();
    }
    const proxied = {
      status: proxiedStatus,
      proxyHits,
      targetHits,
      targetBodyHex: targetBodies[0],
    };

    process.env.NO_PROXY = '127.0.0.1';
    const bypassedDispatcher = createRequestScopedDispatcher(
      new URL(directUrl),
      timeouts,
    );
    let bypassedStatus;
    try {
      const response = await undiciRequest(directUrl, {
        method: 'PUT',
        body: Readable.from([Buffer.from([3, 4, 5]), Buffer.from([129, 130, 253])]),
        dispatcher: bypassedDispatcher,
      });
      bypassedStatus = response.statusCode;
      await response.body.dump();
    } finally {
      await bypassedDispatcher.close();
    }

    return {
      proxied,
      bypassed: {
        status: bypassedStatus,
        proxyHits,
        targetHits,
        targetBodyHex: targetBodies[1],
      },
    };
  } finally {
    if (previousNoProxy === undefined) {
      delete process.env.NO_PROXY;
    } else {
      process.env.NO_PROXY = previousNoProxy;
    }
    _resetProxyForTesting();
    await closeServer(proxy);
    await closeServer(target);
  }
}

async function runProxyReenableScenario() {
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let firstProxyHits = 0;
  let secondProxyHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits++;
    res.end('target-direct');
  });
  const firstProxy = http.createServer((_req, res) => {
    firstProxyHits++;
    res.end('via-first-proxy');
  });
  const secondProxy = http.createServer((_req, res) => {
    secondProxyHits++;
    res.end('via-second-proxy');
  });
  const targetPort = await listen(target);
  const firstProxyPort = await listen(firstProxy);
  const secondProxyPort = await listen(secondProxy);
  try {
    const targetUrl = 'http://127.0.0.1:' + targetPort + '/dynamic-proxy';

    setGlobalProxy('http://127.0.0.1:' + firstProxyPort);
    const firstResponse = await fetch(targetUrl);

    clearGlobalProxy();
    const directResponse = await fetch(targetUrl);

    setGlobalProxy('http://127.0.0.1:' + secondProxyPort);
    const secondResponse = await fetch(targetUrl);

    return {
      firstText: await firstResponse.text(),
      directText: await directResponse.text(),
      secondText: await secondResponse.text(),
      firstProxyHits,
      secondProxyHits,
      targetHits,
    };
  } finally {
    _resetProxyForTesting();
    await closeServer(secondProxy);
    await closeServer(firstProxy);
    await closeServer(target);
  }
}

async function runHttpsProxyScenario() {
  if (!certPath || !keyPath) return undefined;
  _resetBunRuntimeCacheForTesting();
  _resetProxyForTesting();
  let targetHits = 0;
  let proxyRequest;
  const target = http.createServer((_req, res) => {
    targetHits++;
    res.end('target-direct');
  });
  const proxy = https.createServer(
    {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    },
    (req, res) => {
      proxyRequest = { url: req.url };
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('via-https-proxy');
    },
  );
  const targetPort = await listen(target);
  const proxyPort = await listen(proxy);
  try {
    setGlobalProxy('https://127.0.0.1:' + proxyPort);
    const response = await proxiedFetch(
      'http://127.0.0.1:' + targetPort + '/secure-proxy',
      withFetchTimeouts(
        {
          method: 'GET',
          tls: { rejectUnauthorized: false },
        },
        { requestTimeoutMs: 5000 },
      ),
    );
    return {
      status: response.status,
      text: await response.text(),
      proxyUrl: proxyRequest?.url,
      targetHits,
    };
  } finally {
    _resetProxyForTesting();
    await closeServer(proxy);
    await closeServer(target);
  }
}

try {
  const result = {
    bunVersion: globalThis.Bun?.version ?? process.versions.bun ?? 'unknown',
    httpProxy: await runHttpProxyScenario(),
    sseProxy: await runSseProxyScenario(),
    noProxy: await runNoProxyScenario(),
    requestScopedUpload: await runRequestScopedUploadScenario(),
    proxyReenable: await runProxyReenableScenario(),
    httpsProxy: await runHttpsProxyScenario(),
  };
  console.log(RESULT_PREFIX + JSON.stringify(result));
} catch (error) {
  console.error(error?.stack ?? error);
  process.exit(1);
}
`;
}
