/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Plan C "CDP tunnel" end-to-end acceptance (issue #5626).
 *
 * Proves the REAL daemon `/cdp` path works with a MOCK extension standing in for
 * chrome.debugger (no real Chrome): a Node mock connects `/acp` and answers
 * `cdp_command` frames with page-domain CDP, then a direct CDP JSON-RPC client
 * connects to `/cdp` and runs `Runtime.evaluate`. PASS = evaluate === 2 through
 * the real daemon /cdp + emulator + reverse-link.
 *
 * Run:
 *   node packages/cli/src/serve/cdp-tunnel/acceptance/cdp-tunnel-acceptance.mjs
 */

// 【補足】このファイルの役割（上のヘッダー説明の日本語要約）: Plan C「CDP トンネル」（issue #5626）の
// エンドツーエンド受け入れテスト。実 Chrome は使わず、chrome.debugger の代わりに Node 製の
// モック拡張機能（mock extension）を使って、本物のデーモンの `/cdp` 経路が動くことを確かめる。
// 流れ:
//  1. `npm start -- serve` でトンネル有効（QWEN_SERVE_CDP_TUNNEL_OVER_WS=1）の実デーモンを起動し /health を待つ。
//  2. モック拡張機能が `/acp` に接続し、ACP initialize（clientInfo.name = 'qwen-cdp-bridge'）→ mcp_register。
//     以後 `cdp_attach` / `cdp_command` に固定のページ系 CDP 応答を返す。
//  3. 素朴な CDP クライアントが `/cdp` に接続し、puppeteer と同じ手順でページセッションを得て
//     Runtime.evaluate('1 + 1') を実行。
// 合格 = evaluate の結果が 2（デーモンの /cdp + エミュレーター + 逆方向リンクを通った証拠）。
// Node.js 22 以降のグローバル WebSocket / fetch を使うので外部依存は無い。

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
// repo root = .../packages/cli/src/serve/cdp-tunnel/acceptance -> up 6
// リポジトリルート = .../packages/cli/src/serve/cdp-tunnel/acceptance から 6 階層上
const REPO_ROOT = resolve(__dirname, '../../../../../..');

const HOST = '127.0.0.1';
const PORT = 9710;
const BASE = `http://${HOST}:${PORT}`;
const WS_ACP = `ws://${HOST}:${PORT}/acp`;
const WS_CDP = `ws://${HOST}:${PORT}/cdp`;
const SERVER_NAME = 'chrome-tools';
const ACP_INIT_ID = 'mock-ext-acp-init';

// 【補足】各段階の結果。最後にまとめて JSON 出力し、合否判定に使う。
const out = {
  daemonHealthy: false,
  mockExtRegistered: false,
  cdpAttached: false,
  cdpClientConnected: false,
  pages: 0,
  evaluate: null,
  error: null,
};

function log(...args) {
  console.error('[accept]', ...args);
}

function connectWebSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const onOpen = () => {
      cleanup();
      resolve(ws);
    };
    const onError = () => {
      cleanup();
      reject(new Error(`WebSocket connection failed: ${url}`));
    };
    const cleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
  });
}

async function messageDataToString(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return await data.text();
  }
  return String(data);
}

// 【補足】WebSocket 接続／メッセージ文字列化／最小 CDP クライアントは real-tab.mjs と同じ実装
// （こちらは応答タイムアウトが 20 秒）。send() は id で応答を待ち、waitForEvent() は条件に合う
// イベントを待つ。
class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Set();
    ws.addEventListener('message', (event) => {
      void this.handleMessage(event.data);
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const frame = { id, method, params };
    if (sessionId) frame.sessionId = sessionId;
    this.ws.send(JSON.stringify(frame));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for CDP response id=${id}`));
      }, 20_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  waitForEvent(predicate, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.eventWaiters.delete(waiter);
          reject(new Error('timeout waiting for CDP event'));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.eventWaiters.add(waiter);
    });
  }

  async handleMessage(data) {
    let frame;
    try {
      frame = JSON.parse(await messageDataToString(data));
    } catch {
      return;
    }

    if (frame.id !== undefined && this.pending.has(frame.id)) {
      const pending = this.pending.get(frame.id);
      clearTimeout(pending.timer);
      this.pending.delete(frame.id);
      if (frame.error) {
        pending.reject(new Error(JSON.stringify(frame.error)));
      } else {
        pending.resolve(frame.result);
      }
    }

    for (const waiter of [...this.eventWaiters]) {
      if (!waiter.predicate(frame)) continue;
      clearTimeout(waiter.timer);
      this.eventWaiters.delete(waiter);
      waiter.resolve(frame);
    }
  }
}

// 【補足】`/cdp` 側のクライアント動作。ブラウザレベル setAutoAttach でタブセッション、タブセッション上の
// setAutoAttach でページセッションを得て、Runtime.evaluate を実行する（このコマンドだけがモック拡張機能まで届く）。
async function driveCdpEndpoint() {
  const ws = await connectWebSocket(WS_CDP);
  const client = new CdpClient(ws);
  out.cdpClientConnected = true;

  await client.send('Browser.getVersion');
  await client.send('Target.setDiscoverTargets', { discover: true });

  const tabAttached = client.waitForEvent(
    (frame) =>
      frame.method === 'Target.attachedToTarget' &&
      frame.params?.targetInfo?.type === 'tab',
  );
  await client.send('Target.setAutoAttach', {
    autoAttach: true,
    flatten: true,
    waitForDebuggerOnStart: false,
  });
  const tabSessionId = (await tabAttached).params.sessionId;

  const pageAttached = client.waitForEvent(
    (frame) =>
      frame.method === 'Target.attachedToTarget' &&
      frame.sessionId === tabSessionId &&
      frame.params?.targetInfo?.type === 'page',
  );
  await client.send(
    'Target.setAutoAttach',
    {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: false,
    },
    tabSessionId,
  );
  const pageSessionId = (await pageAttached).params.sessionId;

  const result = await client.send(
    'Runtime.evaluate',
    { expression: '1 + 1', returnByValue: true },
    pageSessionId,
  );
  out.pages = 1;
  out.evaluate = result?.result?.value;
  ws.close();
}

/** Page-domain CDP answer, copied from /tmp/planc-spike/mock-cdp.mjs. （ページ系 CDP の固定応答。/tmp/planc-spike/mock-cdp.mjs からコピー） */
// 【補足】モック拡張機能が `cdp_command` に返す結果。evaluate 系は式にタイトル系の語が含まれれば
// 文字列 'Mock Page'、それ以外は数値 2 を返す（受け入れ判定の `evaluate === 2` に対応）。
function pageDomainAnswer(method, params) {
  switch (method) {
    case 'Page.createIsolatedWorld':
      return { executionContextId: 2 };
    case 'Runtime.callFunctionOn':
    case 'Runtime.evaluate': {
      const fn =
        (params && (params.functionDeclaration || params.expression)) || '';
      const value = /title|innerText|textContent/i.test(fn)
        ? { type: 'string', value: 'Mock Page' }
        : { type: 'number', value: 2 };
      return { result: value };
    }
    case 'Page.getFrameTree':
      return {
        frameTree: {
          frame: {
            id: 'FRAME-1',
            loaderId: 'L1',
            url: 'https://example.com/',
            domainAndRegistry: 'example.com',
            securityOrigin: 'https://example.com',
            mimeType: 'text/html',
            secureContextType: 'Secure',
            crossOriginIsolatedContextType: 'NotIsolated',
            gatedAPIFeatures: [],
          },
          childFrames: [],
        },
      };
    case 'Page.getNavigationHistory':
      return {
        currentIndex: 0,
        entries: [
          {
            id: 1,
            url: 'https://example.com/',
            userTypedURL: 'https://example.com/',
            title: 'Mock Page',
            transitionType: 'typed',
          },
        ],
      };
    default:
      return {};
  }
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.status === 200) return true;
    } catch {
      // not up yet
      // まだ起動していない
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * The MOCK EXTENSION: connect /acp, ACP initialize, mcp_register, then service
 * cdp_attach / cdp_command frames by answering page-domain CDP.
 *
 * 日本語
 * モック拡張機能: /acp に接続し、ACP initialize と mcp_register を行った後、ページ系 CDP を応答して
 * cdp_attach / cdp_command フレームを処理する。
 *
 * 【補足】デーモンの起動直後は接続に失敗し得るので、timeoutMs まで 250ms 間隔で再試行する。
 */
async function startMockExtension(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = new Error('mock extension WebSocket failed');
  while (Date.now() < deadline) {
    try {
      return await connectMockExtensionOnce();
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw lastError;
}

function connectMockExtensionOnce() {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(WS_ACP);
    let resolved = false;

    ws.addEventListener('open', () => {
      log('mock-ext: /acp open; sending ACP initialize');
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: ACP_INIT_ID,
          method: 'initialize',
          // Identify as the CDP bridge so the daemon's clientInfo.name gate
          // registers this mock extension (mirrors the real extension).
          // CDP ブリッジとして名乗り、デーモンの clientInfo.name による判定でこのモック拡張機能が
          // 登録されるようにする（実際の拡張機能と同じ）。
          params: { clientInfo: { name: 'qwen-cdp-bridge', version: '1.0.0' } },
        }),
      );
    });

    ws.addEventListener('message', (event) => {
      void handleMessage(event.data);
    });

    async function handleMessage(data) {
      let msg;
      try {
        msg = JSON.parse(await messageDataToString(data));
      } catch {
        return;
      }

      // ACP initialize ack -> register our MCP server and resolve. The CDP path
      // doesn't depend on mcp_registered (the daemon binds the bridge on the
      // first inbound `cdp_*` frame); `mcp_register` just mirrors the real
      // extension's sequence.
      //
      // 日本語
      // ACP initialize の応答 → MCP サーバーを登録して resolve する。CDP 経路は mcp_registered に
      // 依存しない（デーモンは最初に届いた `cdp_*` フレームでブリッジを結び付ける）。`mcp_register` は
      // 実際の拡張機能の手順をなぞっているだけ。
      // 【注意: 実装との差異】現在のデーモン（packages/cli/src/serve/acp-http/index.ts）は、ACP initialize
      // の時点で clientInfo.name が CDP_BRIDGE_CLIENT_NAME なら先回りでブリッジを登録しており、
      // 「最初の `cdp_*` フレームで結び付ける」という説明は古い。
      if (msg.id === ACP_INIT_ID && ('result' in msg || 'error' in msg)) {
        if (msg.error) {
          rejectConn(new Error('ACP initialize failed'));
          return;
        }
        log('mock-ext: ACP initialized; mcp_register', SERVER_NAME);
        ws.send(JSON.stringify({ type: 'mcp_register', server: SERVER_NAME }));
        if (!resolved) {
          resolved = true;
          out.mockExtRegistered = true;
          resolveConn(ws);
        }
        return;
      }

      if (msg.type === 'mcp_registered' && msg.server === SERVER_NAME) {
        log('mock-ext: mcp_registered');
        return;
      }

      // --- CDP tunnel frames from the daemon ---
      // --- デーモンから届く CDP トンネルのフレーム ---
      if (msg.type === 'cdp_attach') {
        out.cdpAttached = true;
        log('mock-ext: cdp_attach -> cdp_attached');
        ws.send(
          JSON.stringify({
            type: 'cdp_attached',
            id: msg.id,
            url: 'https://example.com/',
            title: 'Mock Page',
          }),
        );
        return;
      }

      if (msg.type === 'cdp_command') {
        const { id, method, params } = msg;
        log(`mock-ext: cdp_command <- ${method} (id=${id})`);
        // Runtime.enable: ack + emit executionContextCreated (a real Chrome
        // emits this automatically; the mock synthesizes it so page.evaluate
        // can resolve a context).
        // Runtime.enable: 応答を返し、executionContextCreated を発行する（実 Chrome は自動で発行する。
        // モックでは page.evaluate がコンテキストを解決できるよう合成している）。
        if (method === 'Runtime.enable') {
          ws.send(JSON.stringify({ type: 'cdp_result', id, result: {} }));
          ws.send(
            JSON.stringify({
              type: 'cdp_event',
              method: 'Runtime.executionContextCreated',
              params: {
                context: {
                  id: 1,
                  origin: 'https://example.com',
                  name: '',
                  uniqueId: 'u1',
                  auxData: {
                    frameId: 'FRAME-1',
                    isDefault: true,
                    type: 'default',
                  },
                },
              },
            }),
          );
          return;
        }
        const result = pageDomainAnswer(method, params);
        ws.send(JSON.stringify({ type: 'cdp_result', id, result }));
        return;
      }
      // ignore other /acp traffic
      // その他の /acp 通信は無視する
    }

    ws.addEventListener('error', () => {
      if (!resolved) rejectConn(new Error('mock extension WebSocket failed'));
    });
    ws.addEventListener('close', () => log('mock-ext: /acp closed'));
  });
}

async function main() {
  const workspace = mkdtempSync(`${tmpdir()}/planc-ws-`);
  log('repo root:', REPO_ROOT);
  log('workspace:', workspace);

  // 1. Start the REAL daemon with the flags on.
  // 1. フラグを有効にして本物のデーモンを起動する。
  const daemon = spawn(
    'npm',
    [
      'start',
      '--',
      'serve',
      '--port',
      String(PORT),
      '--hostname',
      HOST,
      '--no-web',
      '--workspace',
      workspace,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        QWEN_SERVE_CDP_TUNNEL_OVER_WS: '1',
        QWEN_SERVE_CLIENT_MCP_OVER_WS: '1',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );

  const cleanup = () => {
    try {
      daemon.kill('SIGTERM');
    } catch {
      /* gone */
      // 既に終了している
    }
  };
  // 【補足】process.exit() で終了するときにもデーモンへ SIGTERM を送り、取り残さないようにする。
  process.on('exit', cleanup);

  try {
    log('waiting for /health ...');
    out.daemonHealthy = await waitForHealth();
    if (!out.daemonHealthy)
      throw new Error('daemon /health never returned 200');
    log('daemon healthy');

    // 2. Mock extension connects + registers over /acp.
    // 2. モック拡張機能が /acp で接続し、登録する。
    const extWs = await startMockExtension();

    // 3. A direct CDP client connects to the REAL daemon /cdp and drives the page.
    // 3. 素朴な CDP クライアントが本物のデーモンの /cdp に接続し、ページを操作する。
    log('direct CDP connect', WS_CDP);
    await driveCdpEndpoint();
    log('Runtime.evaluate 1 + 1 =>', out.evaluate);

    extWs.close();
  } catch (e) {
    out.error = e.message;
    log('ERROR:', e.message);
  } finally {
    cleanup();
  }

  const pass =
    out.daemonHealthy &&
    out.mockExtRegistered &&
    out.cdpClientConnected &&
    out.pages > 0 &&
    out.evaluate === 2;

  console.log('\n=== PLAN C /cdp ACCEPTANCE RESULT ===');
  console.log(JSON.stringify(out, null, 2));
  console.log(
    `\nACCEPTANCE: ${pass ? 'PASS' : 'FAIL'} — Runtime.evaluate 1 + 1 === ${out.evaluate} through the REAL daemon /cdp + emulator + reverse-link to the mock extension`,
  );
  process.exit(pass ? 0 : 1);
}

main();
