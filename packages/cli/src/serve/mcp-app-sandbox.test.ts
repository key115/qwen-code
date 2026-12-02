/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-app-sandbox.ts（MCP Apps = MCP サーバーが提供する HTML UI を Web Shell 上で
// 安全に表示するための「サンドボックス・プロキシ」ページ。server.ts の mountMcpAppSandbox() でマウント）のテスト。
// 主な観点:
//   - CSP（Content-Security-Policy）の許可ドメイン指定の解析で、宣言どおりのオリジンだけを残し、
//     CSP インジェクションや Unicode の大文字小文字畳み込み（case folding）を悪用した値を捨てること
//   - 通常モード: 一度だけ使えるランダムな `<uuid>.localhost` オリジンへリダイレクトし、App ごとに分離すること
//   - data モード: data: URL の iframe で App を読み込み、postMessage の相手（source と origin）を固定すること
//   - 信頼できない親オリジン（hostOrigin）の拒否、シャットダウンとの競合時の後始末
// プロキシページ内のスクリプトは node:vm の runInNewContext で、偽の window/document を与えて実行し、
// メッセージ中継のロジックを直接検証している。HTTP 呼び出しには supertest を使う。

import express, {
  type Application,
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import { runInNewContext } from 'node:vm';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMcpAppCsp,
  mountMcpAppSandbox,
  parseMcpAppCsp,
} from './mcp-app-sandbox.js';

describe('MCP App sandbox', () => {
  // 【補足】mountMcpAppSandbox() が返す破棄関数（専用リスナーの停止など）を集め、各テスト後に呼ぶ。
  const disposers: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });
  // 【補足】サンドボックスをマウントした Express アプリを作るヘルパー。
  const makeApp = () => {
    const app = express();
    disposers.push(mountMcpAppSandbox(app));
    return app;
  };
  // 【補足】リダイレクト先（<uuid>.localhost:ポート）を取得する。実際には 127.0.0.1 の同じポートに接続し、
  // Host ヘッダーで uuid 付きホスト名を指定する（*.localhost の名前解決に依存しないため）。
  const readSandbox = (location: string, path = '/mcp-app-sandbox') => {
    const url = new URL(location);
    return request(`http://127.0.0.1:${url.port}`)
      .get(path)
      .set('Host', url.host);
  };

  // 【補足】宣言されたオリジン（大文字のスキーム/ホストも含む）は connect-src / script-src に残り、
  // 「; script-src *」を混ぜた値（CSP インジェクション）は丸ごと捨てられること。form-action は常に 'none'。
  it('keeps declared origins and drops CSP injection attempts', () => {
    const parsed = parseMcpAppCsp(
      JSON.stringify({
        connectDomains: [
          'https://api.example.com',
          'HTTPS://API2.EXAMPLE.COM',
          'https://bad.test; script-src *',
        ],
        resourceDomains: ['https://*.example.com'],
      }),
    );

    expect(buildMcpAppCsp(parsed)).toContain(
      "connect-src 'self' https://api.example.com",
    );
    expect(buildMcpAppCsp(parsed)).toContain('HTTPS://API2.EXAMPLE.COM');
    expect(buildMcpAppCsp(parsed)).toContain(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: https://*.example.com",
    );
    expect(buildMcpAppCsp(parsed)).toContain("form-action 'none'");
    expect(buildMcpAppCsp(parsed)).not.toContain('bad.test');
  });

  // 【補足】frameDomains と baseUriDomains もそれぞれ frame-src / base-uri に反映されること。
  it('keeps declared frame and base-uri origins', () => {
    const parsed = parseMcpAppCsp(
      JSON.stringify({
        frameDomains: ['https://frames.example.com'],
        baseUriDomains: ['https://base.example.com'],
      }),
    );

    expect(buildMcpAppCsp(parsed)).toContain(
      'frame-src https://frames.example.com',
    );
    expect(buildMcpAppCsp(parsed)).toContain(
      'base-uri https://base.example.com',
    );
    expect(buildMcpAppCsp(parsed)).toContain("form-action 'none'");
  });

  // 【補足】通常モードの一連の流れ:
  //   1. /mcp-app-sandbox?hostOrigin=... は 302 で <uuid>.localhost へリダイレクト（クエリは引き継がない）
  //   2. 分離オリジンでは他のパスやクエリで CSP を変えようとする要求は 404
  //   3. 初回取得は 200 で、サーバー側で固定した CSP（sandbox 指定、frame-src 'none' など）と
  //      Origin-Agent-Cluster ヘッダー付き。2 回目の取得は 404（一度きりの使用）
  //   4. ページ内スクリプトを vm で実行し、親からのメッセージは hostOrigin 一致時のみ srcdoc に反映、
  //      内側 iframe からのメッセージは分離オリジン一致時のみ親へ転送することを確認
  it('redirects to an isolated one-use origin with server-pinned CSP', async () => {
    const app = makeApp();
    const redirect = await request(app)
      .get('/mcp-app-sandbox')
      .query({ hostOrigin: 'http://127.0.0.1:4170' });
    expect(redirect.status).toBe(302);
    expect(redirect.headers['cache-control']).toBe('no-store');
    expect(redirect.text).not.toContain('sandbox-proxy-ready');
    const url = new URL(redirect.headers['location']);
    expect(url.hostname).toMatch(/^[a-f0-9-]{36}\.localhost$/);
    expect(url.search).toBe('');
    expect((await readSandbox(url.href, '/session')).status).toBe(404);
    expect(
      (await readSandbox(url.href, '/mcp-app-sandbox?csp=changed')).status,
    ).toBe(404);
    const response = await readSandbox(url.href);
    expect(response.status).toBe(200);
    expect(response.headers['content-security-policy']).toContain(
      "frame-src 'none'",
    );
    expect(response.headers['content-security-policy']).toContain(
      "form-action 'none'",
    );
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['origin-agent-cluster']).toBe('?1');
    expect(response.headers['content-security-policy']).toMatch(
      /^sandbox allow-scripts allow-forms allow-same-origin;/,
    );
    expect(response.text).toContain(
      "'allow-scripts allow-forms allow-same-origin'",
    );
    expect(response.text).not.toContain("inner.setAttribute('allow'");
    expect((await readSandbox(url.href)).status).toBe(404);

    const script = response.text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
    const inner = {
      setAttribute: vi.fn(),
      style: {},
      contentWindow: { postMessage: vi.fn() },
    };
    const parent = { postMessage: vi.fn() };
    const addEventListener = vi.fn();
    runInNewContext(script!, {
      window: {
        self: {},
        top: {},
        parent,
        location: { origin: url.origin },
        addEventListener,
      },
      document: { createElement: () => inner, body: { appendChild: vi.fn() } },
    });
    const onMessage = addEventListener.mock.calls[0][1];
    onMessage({
      source: parent,
      origin: 'http://other.localhost',
      data: {
        method: 'ui/notifications/sandbox-resource-ready',
        params: { html: 'wrong' },
      },
    });
    expect(inner).not.toHaveProperty('srcdoc');
    onMessage({
      source: parent,
      origin: 'http://127.0.0.1:4170',
      data: {
        method: 'ui/notifications/sandbox-resource-ready',
        params: { html: 'right' },
      },
    });
    expect(inner).toHaveProperty('srcdoc', 'right');
    parent.postMessage.mockClear();
    onMessage({ source: inner.contentWindow, origin: 'null', data: 'wrong' });
    expect(parent.postMessage).not.toHaveBeenCalled();
    onMessage({
      source: inner.contentWindow,
      origin: url.origin,
      data: 'right',
    });
    expect(parent.postMessage).toHaveBeenCalledWith(
      'right',
      'http://127.0.0.1:4170',
    );
  });

  // 【補足】プロキシページがスクロールバーを出さないための CSS（overflow:hidden、iframe の display:block）
  // が含まれることを検証する、見た目の回帰テスト。
  it('never scrolls the proxy page around the App frame', async () => {
    const response = await request(makeApp())
      .get('/mcp-app-sandbox')
      .query({ hostOrigin: 'http://localhost:4170', mode: 'data' });
    expect(response.status).toBe(200);
    // An inline frame leaves a baseline gap below it, which made the proxy a
    // few pixels taller than its frame and showed light default scrollbars.
    // インライン要素の iframe は下にベースライン分の隙間を残すため、プロキシがフレームより数ピクセル
    // 高くなり、明るい既定のスクロールバーが表示されていた。
    expect(response.text).toContain('html,body{overflow:hidden}');
    expect(response.text).toContain('iframe{display:block}');
    expect(response.text).toContain("'display:block;width:100%;height:100%");
  });

  // 【補足】data モードの検証（リダイレクトせず同じ応答でプロキシページを返す）:
  //   1. CSP の frame-src に data: と宣言ドメインが入る
  //   2. 4 MiB の Unicode を含む HTML を受け取ると、iframe.src には小さな（4096 文字未満の）
  //      ブートストラップ用 data: URL だけを設定する（巨大な data: URL を避ける）
  //   3. ブートストラップは準備完了（qwen/data-ready）をプロキシへ通知し、プロキシは内側 iframe からの
  //      通知に限り HTML 本体を postMessage で渡す。ブートストラップは正しい相手・オリジンからの HTML
  //      だけを document.write する
  //   4. 内側 iframe（origin は 'null'）から親への転送も、相手とオリジンが一致する場合に限る
  it('isolates large Unicode HTML as a data document and pins message peers', async () => {
    const response = await request(makeApp())
      .get('/mcp-app-sandbox')
      .query({
        hostOrigin: 'http://localhost:4170',
        mode: 'data',
        csp: JSON.stringify({ frameDomains: ['https://*.tableau.com'] }),
      });
    expect(response.status).toBe(200);
    expect(response.headers['location']).toBeUndefined();
    expect(response.headers['content-security-policy']).toMatch(
      /^sandbox allow-scripts allow-forms allow-same-origin;/,
    );
    expect(response.headers['content-security-policy']).toContain(
      'frame-src data: https://*.tableau.com',
    );
    expect(response.headers['cache-control']).toContain('no-store');
    const script = response.text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    const inner = {
      setAttribute: vi.fn(),
      style: {},
      contentWindow: { postMessage: vi.fn() },
      src: '',
    };
    const parent = { postMessage: vi.fn() };
    const addEventListener = vi.fn();
    runInNewContext(script!, {
      window: {
        self: {},
        top: {},
        parent,
        location: { origin: 'http://localhost:4170' },
        addEventListener,
      },
      document: { createElement: () => inner, body: { appendChild: vi.fn() } },
      btoa,
    });
    const onMessage = addEventListener.mock.calls[0][1];
    const prefix = '<body>圖表 📊</body>';
    const html =
      prefix + 'x'.repeat(4 * 1024 * 1024 - Buffer.byteLength(prefix));
    expect(Buffer.byteLength(html)).toBe(4 * 1024 * 1024);
    const ready = {
      method: 'ui/notifications/sandbox-resource-ready',
      params: { html },
    };
    onMessage({ source: parent, origin: 'https://evil.example', data: ready });
    expect(inner.src).toBe('');
    onMessage({ source: parent, origin: 'http://localhost:4170', data: ready });
    expect(inner.src).toMatch(/^data:text\/html;charset=utf-8;base64,/);
    expect(inner.src.length).toBeLessThan(4096);
    const bootstrap = Buffer.from(inner.src.split(',')[1], 'base64').toString(
      'utf8',
    );
    const bootstrapListener = vi.fn();
    const childDocument = { open: vi.fn(), write: vi.fn(), close: vi.fn() };
    const proxy = { postMessage: vi.fn() };
    runInNewContext(bootstrap.match(/<script>([\s\S]*?)<\/script>/)![1], {
      window: {
        parent: proxy,
        addEventListener: bootstrapListener,
        removeEventListener: vi.fn(),
      },
      document: childDocument,
    });
    expect(proxy.postMessage).toHaveBeenCalledWith(
      { method: 'qwen/data-ready' },
      'http://localhost:4170',
    );
    onMessage({
      source: {},
      origin: 'null',
      data: { method: 'qwen/data-ready' },
    });
    expect(inner.contentWindow.postMessage).not.toHaveBeenCalled();
    onMessage({
      source: inner.contentWindow,
      origin: 'null',
      data: { method: 'qwen/data-ready' },
    });
    expect(inner.contentWindow.postMessage).toHaveBeenCalledWith({ html }, '*');
    const load = bootstrapListener.mock.calls[0][1];
    load({ source: {}, origin: 'http://localhost:4170', data: { html } });
    load({ source: proxy, origin: 'null', data: { html } });
    expect(childDocument.write).not.toHaveBeenCalled();
    load({ source: proxy, origin: 'http://localhost:4170', data: { html } });
    expect(childDocument.write).toHaveBeenCalledWith(html);
    expect(childDocument.close).toHaveBeenCalledOnce();
    expect(inner).not.toHaveProperty('srcdoc');
    parent.postMessage.mockClear();
    onMessage({ source: {}, origin: 'null', data: 'wrong-peer' });
    onMessage({
      source: inner.contentWindow,
      origin: 'http://localhost:4170',
      data: 'wrong-origin',
    });
    expect(parent.postMessage).not.toHaveBeenCalled();
    onMessage({ source: inner.contentWindow, origin: 'null', data: 'right' });
    expect(parent.postMessage).toHaveBeenCalledWith(
      'right',
      'http://localhost:4170',
    );
  });

  // 【補足】リモートの親オリジンは、信頼判定関数（第 2 引数）が現在真を返す正規形のオリジンだけを
  // data モードで受け付ける。通常モード、未信頼のオリジン、パスやユーザー情報付きの URL、'null' は 400。
  // 信頼が取り消されたら（trusted = false）以後は 400 になる。
  it('accepts only currently trusted canonical remote parents in data mode', async () => {
    let trusted = true;
    const app = express();
    disposers.push(
      mountMcpAppSandbox(
        app,
        (origin) => trusted && origin === 'https://host.example',
      ),
    );
    const get = (hostOrigin: string, mode = 'data') =>
      request(app).get('/mcp-app-sandbox').query({ hostOrigin, mode });
    expect((await get('https://host.example')).status).toBe(200);
    expect((await get('https://host.example', '')).status).toBe(400);
    expect((await get('https://evil.example')).status).toBe(400);
    expect((await get('https://host.example/path')).status).toBe(400);
    expect((await get('https://user@host.example')).status).toBe(400);
    expect((await get('null')).status).toBe(400);
    trusted = false;
    expect((await get('https://host.example')).status).toBe(400);
  });

  // 【補足】最初のリクエストで専用リスナーの起動が始まった直後に dispose()（シャットダウン）した場合でも、
  // 登録処理の Promise が確定し、next(エラー) が呼ばれてリダイレクトしないこと（ハングやリークの防止）。
  // Express アプリはハンドラーを捕まえるだけの偽物で代用している。`let handle!:` の `!` は
  // 「後で必ず代入される」ことをコンパイラに伝える明確な代入アサーション。
  it('settles a registration when shutdown races initial listener startup', async () => {
    let handle!: (
      req: Request,
      res: Response,
      next: NextFunction,
    ) => Promise<void>;
    const app = {
      get: (_path: string, handler: typeof handle) => {
        handle = handler;
      },
    } as unknown as Application;
    const dispose = mountMcpAppSandbox(app);
    disposers.push(dispose);
    const next = vi.fn();
    const response = {
      status: vi.fn().mockReturnThis(),
      end: vi.fn(),
      redirect: vi.fn(),
    };
    const registration = handle(
      { query: { hostOrigin: 'http://127.0.0.1:4170' } } as unknown as Request,
      response as unknown as Response,
      next,
    );
    dispose();
    await registration;
    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(response.redirect).not.toHaveBeenCalled();
  });

  // 【補足】同時に 4 つの App を開いても、それぞれ異なるオリジン（uuid）が割り当てられ、
  // ポートは 1 つの専用リスナーを共有することを検証。
  it('assigns concurrent Apps distinct origins on one static listener', async () => {
    const app = makeApp();
    const replies = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app)
          .get('/mcp-app-sandbox')
          .query({ hostOrigin: 'http://localhost:4170' }),
      ),
    );
    const urls = replies.map((reply) => new URL(reply.headers['location']));
    expect(new Set(urls.map((url) => url.origin)).size).toBe(4);
    expect(new Set(urls.map((url) => url.port)).size).toBe(1);
  });

  // 【補足】ループバック以外・サブドメイン付き localhost・file スキーム・'null'・空文字の親オリジンは 400。
  it.each([
    'http://app.localhost:4170',
    'https://evil.example',
    'file://localhost',
    'null',
    '',
  ])('rejects an untrusted parent %s', async (hostOrigin) => {
    const response = await request(makeApp())
      .get('/mcp-app-sandbox')
      .query({ hostOrigin });
    expect(response.status).toBe(400);
  });

  // 【補足】ケルビン記号（U+212A）や長い s ſ（U+017F）のように、Unicode の大文字小文字畳み込みで
  // ASCII の k / s と一致してしまう文字を含むドメインは、CSP ヘッダーに書き込む前に捨てること。
  // 【推測】mcp-app-sandbox.ts の CSP_SOURCE_PATTERN は /i（u フラグなし）なのでこれらは一致しないが、
  // u フラグ追加などで Unicode 畳み込みが有効になり検証をすり抜ける回帰を防ぐ目的。
  it.each([
    'https://K.example.com',
    'https://ſ.example.com',
    'httpſ://example.com',
  ])(
    'drops Unicode case-folding match %s before writing CSP headers',
    async (domain) => {
      const redirect = await request(makeApp())
        .get('/mcp-app-sandbox')
        .query({
          hostOrigin: 'http://127.0.0.1:4170',
          csp: JSON.stringify({ connectDomains: [domain] }),
        });
      const response = await readSandbox(redirect.headers['location']);
      expect(response.status).toBe(200);
      expect(response.headers['content-security-policy']).not.toContain(domain);
    },
  );
});
