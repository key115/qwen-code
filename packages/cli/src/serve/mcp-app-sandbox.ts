/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP Apps（MCP サーバーが提供する HTML UI リソース）を Web Shell 上で
// 安全に表示するための「サンドボックス・プロキシ」ページを配信する。
// - 通常モード: 127.0.0.1 の別ポートに専用 HTTP サーバーを立て、ランダムな `<uuid>.localhost` ホスト
//   （＝毎回別のオリジン）へリダイレクトして、App ごとにオリジンを分離する。
// - data モード（mode=data）: 同じオリジンでプロキシページを返し、App 本体は data: URL の iframe で読み込む。
// プロキシページは親（Web Shell）と内側 iframe（App）の間で postMessage を中継する。
// 呼び出し元: packages/cli/src/serve/server.ts の mountMcpAppSandbox(app, ...)。
import type { Application, Request } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

// 【補足】MCP App リソースが要求する CSP（Content-Security-Policy）の許可ドメイン群。
interface McpAppResourceCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

// 【補足】CSP 指定のクエリ文字列長の上限と、許可するソース表現の形式
// （http/https/ws/wss のスキーム + ホスト（先頭 `*.` のワイルドカード可）+ 任意のポートのみ）。
// `'unsafe-*'` やセミコロンなどを混入させて CSP を書き換える攻撃（CSP インジェクション）を防ぐ。
const MAX_CSP_QUERY_LENGTH = 8192;
const CSP_SOURCE_PATTERN =
  /^(?:https?|wss?):\/\/(?:\*\.)?[a-z0-9.-]+(?::\d+)?$/i;

// 【補足】配列のうち CSP_SOURCE_PATTERN に合う文字列だけを残す。
// filter のコールバックの戻り値型 `domain is string` は型ガードで、結果が string[] に絞り込まれる。
function sanitizeCspDomains(domains: unknown): string[] {
  if (!Array.isArray(domains)) return [];
  return domains.filter(
    (domain): domain is string =>
      typeof domain === 'string' && CSP_SOURCE_PATTERN.test(domain),
  );
}

// 【補足】クエリ `csp`（JSON 文字列）を解析し、各ドメイン配列をサニタイズして返す。不正なら undefined。
export function parseMcpAppCsp(value: unknown): McpAppResourceCsp | undefined {
  if (typeof value !== 'string' || value.length > MAX_CSP_QUERY_LENGTH) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return {
      connectDomains: sanitizeCspDomains(parsed['connectDomains']),
      resourceDomains: sanitizeCspDomains(parsed['resourceDomains']),
      frameDomains: sanitizeCspDomains(parsed['frameDomains']),
      baseUriDomains: sanitizeCspDomains(parsed['baseUriDomains']),
    };
  } catch {
    return undefined;
  }
}

// 【補足】App 用の CSP ヘッダー値を組み立てる。既定は自オリジン + インライン（script は eval・blob:・data: も可）で、
// App が宣言したドメインだけを各ディレクティブに追加する。frame-src は data モードなら data: を許可、
// それ以外は宣言が無ければ 'none'。form 送信・object・base-uri は原則禁止。
export function buildMcpAppCsp(
  csp?: McpAppResourceCsp,
  dataMode = false,
): string {
  const resources = sanitizeCspDomains(csp?.resourceDomains).join(' ');
  const connections = sanitizeCspDomains(csp?.connectDomains).join(' ');
  const frames = sanitizeCspDomains(csp?.frameDomains).join(' ');
  const baseUris = sanitizeCspDomains(csp?.baseUriDomains).join(' ');
  return [
    "default-src 'self' 'unsafe-inline'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resources}`.trim(),
    `style-src 'self' 'unsafe-inline' blob: data: ${resources}`.trim(),
    `img-src 'self' data: blob: ${resources}`.trim(),
    `font-src 'self' data: blob: ${resources}`.trim(),
    `media-src 'self' data: blob: ${resources}`.trim(),
    `connect-src 'self' ${connections}`.trim(),
    `worker-src 'self' blob: ${resources}`.trim(),
    dataMode
      ? `frame-src data: ${frames}`.trim()
      : frames
        ? `frame-src ${frames}`
        : "frame-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    baseUris ? `base-uri ${baseUris}` : "base-uri 'none'",
  ].join('; ');
}

// 【補足】プロキシページの HTML テンプレート（String.raw のテンプレート文字列）。__HOST_ORIGIN__ と
// __DATA_MODE__ は配信時に置換される。文字列内のコメントはページのスクリプトの一部なので触らず、
// ここで動作を説明する:
// 1. トップレベルで開かれた場合（iframe 内でない）は何もしない。
// 2. 内側 iframe を sandbox 属性付きで作る。
// 3. 親からのメッセージは origin が hostOrigin のときだけ受け付ける。
//    'ui/notifications/sandbox-resource-ready' で App の HTML を受け取り、
//    通常モードは srcdoc に、data モードは小さなブートストラップを data: URL で読み込ませてから
//    postMessage で HTML 本体を渡す（巨大な App で URL が長くなりすぎるのを避けるため）。
//    それ以外のメッセージは内側 iframe に転送する。
// 4. 内側 iframe からのメッセージは親（hostOrigin 宛て）へ転送する。
// 5. 準備完了を 'ui/notifications/sandbox-proxy-ready' で親に通知する。
const MCP_APP_SANDBOX_HTML = String.raw`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>html,body,iframe{box-sizing:border-box;width:100%;height:100%;margin:0;border:0;background:transparent}html,body{overflow:hidden}iframe{display:block}</style>
  </head>
  <body>
    <script>
      (() => {
        if (window.self === window.top) return;
        const hostOrigin = __HOST_ORIGIN__;
        const dataMode = __DATA_MODE__;
        let pendingHtml;
        const inner = document.createElement('iframe');
        inner.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
        // Block display avoids the inline baseline gap that made the proxy page
        // a few pixels taller than its frame and gave it its own scrollbars.
        inner.style.cssText = 'display:block;width:100%;height:100%;border:0;background:transparent';
        document.body.appendChild(inner);

        window.addEventListener('message', (event) => {
          if (event.source === window.parent) {
            if (event.origin !== hostOrigin) return;
            if (event.data?.method === 'ui/notifications/sandbox-resource-ready') {
              const params = event.data.params || {};
              if (typeof params.html === 'string') {
                if (dataMode) {
                  pendingHtml = params.html;
                  // Keep the navigation URL small; large Apps travel over postMessage.
                  const bootstrap = '<meta charset="utf-8"><script>(' + (() => {
                    window.addEventListener('message', function load(event) {
                      if (event.source !== window.parent || event.origin !== __PROXY_ORIGIN__ || typeof event.data?.html !== 'string') return;
                      window.removeEventListener('message', load);
                      document.open();
                      document.write(event.data.html);
                      document.close();
                    });
                    window.parent.postMessage({ method: 'qwen/data-ready' }, __PROXY_ORIGIN__);
                  }).toString().replaceAll('__PROXY_ORIGIN__', JSON.stringify(window.location.origin)) + ')();<\/script>';
                  inner.src = 'data:text/html;charset=utf-8;base64,' + btoa(bootstrap);
                } else {
                  inner.srcdoc = params.html;
                }
              }
              return;
            }
            inner.contentWindow?.postMessage(event.data, '*');
            return;
          }
          if (event.source === inner.contentWindow && event.origin === (dataMode ? 'null' : window.location.origin)) {
            if (dataMode && event.data?.method === 'qwen/data-ready' && pendingHtml !== undefined) {
              inner.contentWindow.postMessage({ html: pendingHtml }, '*');
              pendingHtml = undefined;
              return;
            }
            window.parent.postMessage(event.data, hostOrigin);
          }
        });
        window.parent.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/sandbox-proxy-ready',
          params: {},
        }, hostOrigin);
      })();
    </script>
  </body>
</html>`;

// 【補足】クエリ hostOrigin（埋め込み元 Web Shell のオリジン）を検証する。
// http/https で、値がオリジンそのもの（パス等なし）であり、ループバック（localhost・[::1]・127.x.x.x）
// か allowsOrigin() が許可したオリジンのときだけ受け付ける。任意サイトが App を埋め込んで
// postMessage を受け取れないようにするため。
function parseHostOrigin(
  value: unknown,
  allowsOrigin: (origin: string) => boolean,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    const octets = url.hostname.split('.');
    const ipv4Loopback =
      octets.length === 4 &&
      octets[0] === '127' &&
      octets
        .slice(1)
        .every((octet) => /^\d+$/.test(octet) && Number(octet) <= 255);
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      url.origin === value &&
      (['localhost', '[::1]'].includes(url.hostname) ||
        ipv4Loopback ||
        allowsOrigin(url.origin))
    ) {
      return url.origin;
    }
  } catch {
    // Invalid origins must not mint a sandbox document.
    // 不正なオリジンに対してサンドボックス文書を発行してはならない。
  }
  return undefined;
}

// 【補足】`GET /mcp-app-sandbox` を登録し、後片付け用の関数（dispose）を返す。
// - data モード: その場でプロキシページを返す。allowsOrigin は data モードでのみ参照される。
// - 通常モード: 専用サーバーを（初回のみ）起動し、`<uuid>.localhost:<port>` ホストに一回限り・60 秒有効の
//   エントリ（hostOrigin と CSP）を pending に登録して 302 リダイレクトする。専用サーバーは Host ヘッダーで
//   エントリを引き、一度使ったら削除する。pending は最大 256 件で、古いものから捨てる。
// start() は `??=` で起動 Promise をメモ化し、失敗時はリセットして次回再試行できるようにする。
// `server.unref()` により、この補助サーバーだけではプロセスを生かし続けない。
export function mountMcpAppSandbox(
  app: Application,
  allowsOrigin: (origin: string, req: Request) => boolean = () => false,
): () => void {
  const pending = new Map<
    string,
    { hostOrigin: string; csp: string; expiresAt: number }
  >();
  let closed = false;
  let port: Promise<number> | undefined;
  const server = createServer((req, res) => {
    const host = req.headers.host;
    const resource = host ? pending.get(host) : undefined;
    if (
      req.method !== 'GET' ||
      req.url !== '/mcp-app-sandbox' ||
      !resource ||
      resource.expiresAt <= Date.now()
    ) {
      res.writeHead(404).end();
      return;
    }
    // A consumed origin cannot be repopulated with another App or weaker CSP.
    // 一度使われたオリジンに、別の App やより弱い CSP を再登録することはできない。
    pending.delete(host!);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `sandbox allow-scripts allow-forms allow-same-origin; ${resource.csp}`,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'origin',
      'Origin-Agent-Cluster': '?1',
    });
    res.end(
      MCP_APP_SANDBOX_HTML.replace(
        '__HOST_ORIGIN__',
        JSON.stringify(resource.hostOrigin),
      ).replace('__DATA_MODE__', 'false'),
    );
  });
  const start = () => {
    port ??= new Promise<number>((resolve, reject) => {
      const onClose = () => {
        server.off('error', onError);
        reject(new Error('MCP App sandbox is closed'));
      };
      const onError = (error: Error) => {
        server.off('close', onClose);
        reject(error);
      };
      server.once('close', onClose);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        server.off('close', onClose);
        if (closed) {
          server.close();
          reject(new Error('MCP App sandbox is closed'));
          return;
        }
        server.unref();
        resolve((server.address() as { port: number }).port);
      });
    }).catch((error: unknown) => {
      port = undefined;
      throw error;
    });
    return port;
  };
  app.get('/mcp-app-sandbox', async (req, res, next) => {
    const dataMode = req.query['mode'] === 'data';
    const hostOrigin = parseHostOrigin(
      req.query['hostOrigin'],
      (origin) => dataMode && allowsOrigin(origin, req),
    );
    if (!hostOrigin) {
      res.status(400).end();
      return;
    }
    if (closed) {
      res.status(503).end();
      return;
    }
    if (dataMode) {
      res
        .set({
          'Content-Security-Policy': `sandbox allow-scripts allow-forms allow-same-origin; ${buildMcpAppCsp(parseMcpAppCsp(req.query['csp']), true)}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'origin',
        })
        .type('html')
        .send(
          MCP_APP_SANDBOX_HTML.replace(
            '__HOST_ORIGIN__',
            JSON.stringify(hostOrigin),
          ).replace('__DATA_MODE__', 'true'),
        );
      return;
    }
    try {
      const sandboxPort = await start();
      if (closed) {
        res.status(503).end();
        return;
      }
      for (const [host, resource] of pending) {
        if (resource.expiresAt <= Date.now()) pending.delete(host);
      }
      while (pending.size >= 256) {
        pending.delete(pending.keys().next().value!);
      }
      const host = `${randomUUID()}.localhost:${sandboxPort}`;
      pending.set(host, {
        hostOrigin,
        csp: buildMcpAppCsp(parseMcpAppCsp(req.query['csp'])),
        expiresAt: Date.now() + 60_000,
      });
      res
        .set('Cache-Control', 'no-store')
        .redirect(302, `http://${host}/mcp-app-sandbox`);
    } catch (error) {
      next(error);
    }
  });
  return () => {
    closed = true;
    pending.clear();
    server.close();
    server.closeAllConnections();
  };
}
