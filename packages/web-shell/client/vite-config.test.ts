/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { preview } from 'vite';
import type { ConfigEnv, ProxyOptions, UserConfig } from 'vite';
import viteConfig, {
  BRAND_ROUTE_PROXY,
  createDevelopmentMiddleware,
  daemonProxyFailure,
  MANAGED_AGENT_JAVA_ROUTE_PROXY,
  MANAGED_AGENT_PUBLIC_ROUTE_PROXY,
  probeAddress,
  probeDaemonTarget,
  probeHostname,
  QUALIFIED_ACP_WS_PROXY,
  QUALIFIED_VOICE_STREAM_PROXY,
} from '../vite.config';

// 【補足】このファイルの役割: packages/web-shell/vite.config.ts（Web Shell の開発サーバー/プレビューサーバー設定）の単体テスト。
// 開発時の Web Shell はブラウザから Vite 開発サーバーにアクセスし、Vite がデーモン（qwen serve、既定 http://127.0.0.1:4170）の
// API へリクエストを中継（プロキシ）する。このテストは主に次を検証する:
// 1. SPA のルーティング（/settings などのページ遷移を index.html に書き換える）と CSP ヘッダー。
// 2. どの URL をデーモンへ転送し、どれをクライアントのソースモジュールとして Vite 自身が返すか（bypass）。
//    デーモンの API パスとクライアントのソースディレクトリ名（/live/, /session-catalog/ など）が重なるため重要。
// 3. デーモンに接続できないときのエラー応答（502 + 原因ラベル）と、起動時の接続確認（probe）。
// 【補足】vi.stubEnv() は環境変数を一時的に差し替え、onTestFinished() で各テスト終了時に元へ戻している。

// 【補足】vite.config.ts の default export は「環境情報を受け取って設定を返す関数」なので、
// 開発サーバー（command: 'serve'）として呼び出して設定オブジェクトを得るヘルパー。
function loadConfig(): UserConfig {
  const factory = viteConfig as (env: ConfigEnv) => UserConfig;
  return factory({
    command: 'serve',
    mode: 'test',
    isSsrBuild: false,
    isPreview: false,
  });
}

describe('Web Shell settings development route', () => {
  // 【補足】createDevelopmentMiddleware() が返す Connect ミドルウェアを、最小限のモック req/res/next で 1 回実行する。
  // ミドルウェアは req.url を書き換えてから next() を呼ぶので、書き換え後の req.url を検証できる。
  function runMiddleware(method: string, url: string, accept?: string) {
    const req = {
      method,
      url,
      headers: accept ? { accept } : {},
    } as unknown as IncomingMessage;
    const res = { setHeader: vi.fn() } as unknown as ServerResponse;
    const next = vi.fn();

    createDevelopmentMiddleware()(req, res, next);
    return { req, res, next };
  }

  // 【補足】HTML を要求する /settings 系の GET は SPA の index.html に書き換えられ、CSP ヘッダーが付くこと。
  // これがないと Vite は拡張子なしの /settings を settings.ts（ソース）に解決してしまう。
  it.each(['/settings', '/settings?theme=dark', '/settings/'])(
    'rewrites %s to the SPA document',
    (url) => {
      const { req, res, next } = runMiddleware('GET', url, 'text/html');

      expect(req.url).toBe('/index.html');
      expect(res.setHeader).toHaveBeenCalledWith(
        'Content-Security-Policy',
        expect.stringContaining("default-src 'self'"),
      );
      expect(next).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ソースモジュール /settings.ts そのものへのリクエストは書き換えない。
  it('does not claim the settings source module', () => {
    const { req, next } = runMiddleware('GET', '/settings.ts', 'text/html');

    expect(req.url).toBe('/settings.ts');
    expect(next).toHaveBeenCalledOnce();
  });

  // 【補足】POST や、HTML を要求しない（Accept が text/html を含まない）リクエストはページ遷移ではないので書き換えない。
  it.each([
    ['POST', '/settings', 'text/html'],
    ['GET', '/settings', '*/*'],
  ])('leaves non-document requests untouched', (method, url, accept) => {
    const { req } = runMiddleware(method, url, accept);

    expect(req.url).toBe(url);
  });
});

// 【補足】`vite preview`（ビルド済みファイルの配信サーバー）を実際に起動し、HTML 応答の CSP（Content-Security-Policy）の
// connect-src（通信を許可する接続先）が URL の ?daemon= で選んだデーモンに限定されることを検証する。
// - ?daemon= に有効なオリジンがあれば、その https:// と wss://（WebSocket）を許可する。
// - 不正値や指定なしなら 'self' のみ。
// - 環境変数 QWEN_SERVE_CLIENT_MCP_OVER_WS が '0'/'false' 以外で設定されていれば（空文字も有効扱い）、
//   デスクトップ側の MCP 中継（http://127.0.0.1:47821）も許可する。表の 2 列目がその期待値。
// 一時ディレクトリに index.html を置き、port: 0（空いているポートを自動選択）で起動して fetch で確かめる。
it.each([
  [undefined, false],
  ['0', false],
  [' FALSE ', false],
  ['1', true],
  [' TRUE ', true],
  ['', true],
] as const)(
  'serves preview documents with CSP scoped to the selected daemon (desktop=%s)',
  async (desktopRelay, enabled) => {
    vi.stubEnv('QWEN_SERVE_CLIENT_MCP_OVER_WS', desktopRelay);
    onTestFinished(() => vi.unstubAllEnvs());
    const dist = await mkdtemp(join(tmpdir(), 'web-shell-preview-'));
    onTestFinished(() => rm(dist, { recursive: true, force: true }));
    await writeFile(
      join(dist, 'index.html'),
      '<!doctype html><title>Preview</title>',
    );
    const server = await preview({
      ...loadConfig(),
      configFile: false,
      build: { outDir: dist },
      preview: { host: '127.0.0.1', port: 0 },
    });
    onTestFinished(() => server.close());
    const baseUrl = server.resolvedUrls!.local[0];
    for (const [query, expected] of [
      [
        '?daemon=https%3A%2F%2Fdaemon.example.com%3A4170',
        "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
      ],
      ['//', "connect-src 'self'"],
      ['', "connect-src 'self'"],
    ]) {
      const response = await fetch(`${baseUrl}${query}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('<title>Preview</title>');
      expect(
        response.headers.get('Content-Security-Policy')?.split('; '),
      ).toContain(expected + (enabled ? ' http://127.0.0.1:47821' : ''));
    }
  },
);

describe('Web Shell Voice development proxy', () => {
  // 【補足】音声（Voice）ストリームの WebSocket は、ワークスペース付きのパス（/workspaces/<id>/voice/stream）だけを
  // ws: true でデーモンへプロキシし、同じ名前を含むクライアントのソース（/voice/voiceModels.ts）は対象外にすること。
  it('proxies only qualified Voice stream upgrades', () => {
    const config = loadConfig();
    const proxy = config.server?.proxy;
    const qualified = proxy?.[QUALIFIED_VOICE_STREAM_PROXY];

    expect(qualified).not.toBeTypeOf('string');
    expect(
      qualified && typeof qualified !== 'string' ? qualified.ws : false,
    ).toBe(true);
    expect(
      new RegExp(QUALIFIED_VOICE_STREAM_PROXY).test(
        '/workspaces/id/voice/stream',
      ),
    ).toBe(true);
    expect(
      new RegExp(QUALIFIED_VOICE_STREAM_PROXY).test('/voice/voiceModels.ts'),
    ).toBe(false);
  });
});

describe('Web Shell local-files development proxy', () => {
  // 【補足】ACP（Agent Client Protocol: クライアントとエージェントの通信プロトコル）の WebSocket を、
  // 主以外のワークスペース用のパス /workspaces/<id>/acp だけでプロキシすること。
  // 素の /acp や、id 部分にスラッシュを含む不正なパスにはマッチしない。
  it('proxies qualified ACP WebSocket upgrades for secondary workspaces', () => {
    const config = loadConfig();
    const proxy = config.server?.proxy;
    const qualified = proxy?.[QUALIFIED_ACP_WS_PROXY];

    expect(qualified).not.toBeTypeOf('string');
    expect(
      qualified && typeof qualified !== 'string' ? qualified.ws : false,
    ).toBe(true);
    expect(new RegExp(QUALIFIED_ACP_WS_PROXY).test('/workspaces/id/acp')).toBe(
      true,
    );
    expect(new RegExp(QUALIFIED_ACP_WS_PROXY).test('/acp')).toBe(false);
    expect(new RegExp(QUALIFIED_ACP_WS_PROXY).test('/workspaces/a/b/acp')).toBe(
      false,
    );
  });
});

describe('Web Shell brand development proxy', () => {
  it('proxies the brand route without claiming the brandContext source module', () => {
    const proxy = loadConfig().server?.proxy;
    const brand = proxy?.[BRAND_ROUTE_PROXY];

    expect(brand).not.toBeTypeOf('string');
    expect(brand).toBeDefined();
    // A bare `/brand` prefix also matches `/brandContext.ts`, the client source
    // module main.tsx and App.tsx import for a value; proxying that to the
    // daemon stops the module graph from loading and blanks the dev page.
    // 単なる `/brand` の前方一致だと `/brandContext.ts` にもマッチしてしまう。これは main.tsx と App.tsx が
    // 値として import しているクライアントのソースモジュールで、それをデーモンへプロキシすると
    // モジュールグラフの読み込みが止まり、開発ページが真っ白になる。
    expect(new RegExp(BRAND_ROUTE_PROXY).test('/brand')).toBe(true);
    expect(new RegExp(BRAND_ROUTE_PROXY).test('/brand/')).toBe(true);
    expect(new RegExp(BRAND_ROUTE_PROXY).test('/brandContext.ts')).toBe(false);
  });
});

describe('Web Shell MCP App development proxy', () => {
  // 【補足】MCP App（MCP サーバーが提供する UI）を表示するサンドボックス用ドキュメント /mcp-app-sandbox は、
  // bypass（HTML 要求を index.html に置き換える処理）を無効にして、常にデーモンへ転送すること。
  it('proxies the sandbox document to the daemon', () => {
    const sandboxProxy = loadConfig().server?.proxy?.['/mcp-app-sandbox'];
    expect(sandboxProxy).not.toBeTypeOf('string');
    expect(sandboxProxy).toBeDefined();
    expect((sandboxProxy as ProxyOptions).bypass).toBeUndefined();
  });
});

describe('Web Shell standalone session development proxy', () => {
  // 【補足】/standalone/sessions は /session と同じプロキシ設定オブジェクトを共有すること。
  it('proxies standalone session routes to the daemon', () => {
    const proxy = loadConfig().server?.proxy;
    expect(proxy?.['/standalone/sessions']).toBe(proxy?.['/session']);
  });
});

describe('Web Shell Java Managed Agent development proxy', () => {
  // 【補足】Java 実装の Managed Agent サーバー（packages/managed-agent-server）向けの 2 つのパス
  // （Web Shell 用メタデータ API と公開アーティファクト）が、同じプロキシ設定で Java サーバーへ転送されること。
  it('proxies Java WebShell metadata and public artifact bytes', () => {
    const proxy = loadConfig().server?.proxy;
    const managed = proxy?.[MANAGED_AGENT_JAVA_ROUTE_PROXY];

    expect(managed).not.toBeTypeOf('string');
    expect(managed).toBeDefined();
    // Compare against the same expression the config uses: the README's
    // dual-path setup exports this variable for real development.
    // 設定ファイルと同じ式と比較する: README の二系統構成の手順では、実際の開発時にこの環境変数を export するため。
    expect((managed as ProxyOptions).target).toBe(
      process.env['QWEN_MANAGED_AGENT_JAVA_URL'] ?? 'http://127.0.0.1:8080',
    );
    expect(MANAGED_AGENT_JAVA_ROUTE_PROXY).toBe('/api/agent/web-shell/v1');
    expect(MANAGED_AGENT_PUBLIC_ROUTE_PROXY).toBe('/v1/agents');
    expect(proxy?.[MANAGED_AGENT_PUBLIC_ROUTE_PROXY]).toBe(managed);
  });
});

describe('Web Shell client source proxy bypass', () => {
  // 【補足】/session プロキシの bypass は、/session-catalog/ 配下の .ts ソースを要求する GET（sec-fetch-dest: script）に対して
  // req.url をそのまま返す（＝プロキシせず Vite がソースとして配信する）こと。
  it('serves session catalog source modules instead of proxying them', () => {
    const sessionProxy = loadConfig().server?.proxy?.['/session'];
    expect(sessionProxy).not.toBeTypeOf('string');
    expect(sessionProxy).toBeDefined();
    const options = sessionProxy as ProxyOptions;
    const request = {
      method: 'GET',
      url: '/session-catalog/session-catalog-hooks.ts',
      headers: { 'sec-fetch-dest': 'script' },
    } as unknown as IncomingMessage;

    expect(
      options.bypass?.(request, {} as unknown as ServerResponse, options),
    ).toBe(request.url);
  });

  // 【補足】同様に /live/ 配下のソースモジュール（useLiveVoice.ts など）もプロキシしないこと。
  it('serves live source modules instead of proxying them', () => {
    const liveProxy = loadConfig().server?.proxy?.['/live'];
    expect(liveProxy).not.toBeTypeOf('string');
    expect(liveProxy).toBeDefined();
    const options = liveProxy as ProxyOptions;
    const request = {
      method: 'GET',
      url: '/live/useLiveVoice.ts',
      headers: { 'sec-fetch-dest': 'script' },
    } as unknown as IncomingMessage;

    expect(
      options.bypass?.(request, {} as unknown as ServerResponse, options),
    ).toBe(request.url);
  });
});

describe('Web Shell daemon API proxy coverage', () => {
  // Without its own entry the SPA fallback answers these with index.html in
  // dev and the page fails JSON parsing on open.
  // 専用のプロキシ設定がないと、開発時は SPA のフォールバックがこれらに index.html を返してしまい、
  // ページを開いたときに JSON の解析に失敗する。
  it.each([
    { prefix: '/standalone', url: '/standalone/status' },
    { prefix: '/live', url: '/live/status' },
    // The only unqualified route in this namespace is the watches listing.
    // この名前空間でワークスペース修飾のないルートは、監視（watches）一覧だけである。
    { prefix: '/autofix-pr', url: '/autofix-pr/watches' },
  ])('proxies $prefix API routes', ({ prefix, url }) => {
    const proxy = loadConfig().server?.proxy?.[prefix];
    expect(proxy).not.toBeTypeOf('string');
    expect(proxy).toBeDefined();
    const options = proxy as ProxyOptions;
    const request = {
      method: 'GET',
      url,
      headers: { accept: '*/*' },
    } as unknown as IncomingMessage;

    // API fetches must NOT bypass to the shell; undefined means "proxy it".
    // API の fetch は Web Shell 側へ迂回（bypass）してはならない。undefined は「プロキシせよ」の意味。
    expect(
      options.bypass?.(request, {} as unknown as ServerResponse, options),
    ).toBeUndefined();
  });
});

describe('Web Shell remote workspace development proxy', () => {
  // Proxy keys are path-prefix matches, so the `/workspace` entry cannot reach
  // `/remote-workspace*`. Without their own entries the SPA fallback answers
  // the browse leg with index.html and the dialog fails JSON parsing in dev.
  // プロキシのキーはパスの前方一致なので、`/workspace` のエントリでは `/remote-workspace*` に届かない。
  // 専用のエントリがないと、SPA のフォールバックがディレクトリ参照のリクエストに index.html を返し、
  // 開発時にダイアログが JSON 解析に失敗する。
  // 【補足】リモートワークスペース（別マシンのデーモン上のディレクトリ）を追加するダイアログで使う
  // パス候補 API と登録 API が、どちらもデーモンへプロキシされることを確認する。
  it.each([
    {
      key: '/remote-workspace-path-suggestions',
      method: 'GET',
      url: '/remote-workspace-path-suggestions?daemon=http%3A%2F%2Fb.test%3A4170&prefix=%2Fsrv%2F',
    },
    { key: '/remote-workspaces', method: 'POST', url: '/remote-workspaces' },
  ])('proxies $key to the daemon', ({ key, method, url }) => {
    const proxy = loadConfig().server?.proxy;
    expect(proxy?.[key]).not.toBeTypeOf('string');
    const options = proxy?.[key] as ProxyOptions | undefined;
    expect(options).toBeDefined();
    const request = {
      method,
      url,
      headers: { accept: '*/*' },
    } as unknown as IncomingMessage;

    expect(
      options?.bypass?.(request, {} as unknown as ServerResponse, options),
    ).toBeUndefined();
  });
});

describe('Web Shell launcher-supplied open path', () => {
  // scripts/managed-agent-dev.js hands the token-bearing open path through
  // the environment instead of argv; server.open is where it lands.
  // scripts/managed-agent-dev.js は、トークンを含む「開く URL パス」をコマンドライン引数（argv）ではなく
  // 環境変数で渡す（argv だと ps コマンド等で他ユーザーに見えるため【推測】）。それを受け取るのが server.open。
  // 【補足】環境変数 QWEN_WEB_SHELL_OPEN_PATH があれば、開発サーバー起動時にそのパスをブラウザで開く。
  it('opens the path QWEN_WEB_SHELL_OPEN_PATH carries', () => {
    vi.stubEnv('QWEN_WEB_SHELL_OPEN_PATH', '/?managed=1&token=PROBETOKEN');
    onTestFinished(() => vi.unstubAllEnvs());

    expect(loadConfig().server?.open).toBe('/?managed=1&token=PROBETOKEN');
  });

  // 【補足】環境変数がなければブラウザを自動で開かない（server.open が undefined）。
  it('stays closed when no launcher set the variable', () => {
    vi.stubEnv('QWEN_WEB_SHELL_OPEN_PATH', undefined);
    onTestFinished(() => vi.unstubAllEnvs());

    expect(loadConfig().server?.open).toBeUndefined();
  });
});

describe('Web Shell daemon proxy failure', () => {
  // 【補足】/session プロキシの configure() に偽の proxy（EventEmitter）を渡してエラーハンドラーを登録させ、
  // 'error' イベントを発火させるヘルパー。既定のエラーは「接続拒否（ECONNREFUSED）」。
  // 実際の http-proxy を起動せずに、エラー時の応答処理だけを検証できる。
  function emitProxyError(
    res: unknown,
    error: Error & { code?: string } = Object.assign(
      new Error('connect ECONNREFUSED'),
      { code: 'ECONNREFUSED' },
    ),
  ) {
    const options = loadConfig().server?.proxy?.['/session'] as ProxyOptions;
    const proxy = new EventEmitter();
    (options.configure as (proxy: EventEmitter) => void)(proxy);
    proxy.emit('error', error, {} as IncomingMessage, res);
  }

  // 【補足】デーモンに接続できないとき、Vite 既定の空の 500 ではなく、code: 'daemon_unreachable' を持つ
  // JSON の 502（Bad Gateway）を返すこと。原因がデーモン不在だと画面やログで分かるようにするため。
  it('answers an unreachable daemon with a labeled 502 instead of an empty 500', () => {
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    };

    emitProxyError(res);

    expect(res.writeHead).toHaveBeenCalledWith(502, {
      'content-type': 'application/json',
    });
    const body = JSON.parse(String(res.end.mock.calls[0]?.[0]));
    expect(body.code).toBe('daemon_unreachable');
    // readDaemonError surfaces `error` to the operator; the sentence with
    // the target and errno must live there, not under a machine token.
    // readDaemonError は `error` を運用者に表示する。接続先とエラー番号（errno）を含む文は、
    // 機械向けのトークン（code）ではなく、そこ（error）に入っていなければならない。
    expect(body.error).toContain('ECONNREFUSED');
    // The fixture error names no address, so only the target clause can
    // supply it. Compare against the expression the config resolves, so an
    // exported QWEN_DAEMON_URL does not turn this file red.
    // フィクスチャのエラーはアドレスを含まないので、アドレスを提供できるのは接続先を示す句だけ。
    // 設定が解決するのと同じ式と比較することで、QWEN_DAEMON_URL が export されていてもこのファイルが失敗しないようにする。
    const target =
      process.env['QWEN_DAEMON_URL']?.trim() || 'http://127.0.0.1:4170';
    expect(body.error).toContain(target);
  });

  // ECONNREFUSED alone cannot tell the classifier apart from the old
  // hardcoded body; drive the real handler with a reset so the
  // present-but-broken branch is pinned end to end.
  // ECONNREFUSED だけでは、分類処理と、以前のハードコードされた本文とを区別できない。
  // 接続リセットで実際のハンドラーを動かし、「存在するが壊れている」分岐を端から端まで固定する。
  it('attributes a mid-request reset through the real proxy handler', () => {
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    };

    emitProxyError(
      res,
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    );

    const body = JSON.parse(String(res.end.mock.calls[0]?.[0]));
    expect(body.code).toBe('daemon_proxy_error');
    expect(body.error).not.toContain('No daemon answered');
    expect(body.error).toContain('ECONNRESET');
  });

  // 【補足】既にヘッダー送信済み（headersSent: true）の応答には何も書き込まない。
  // 二重に書くと Node.js が「ヘッダー送信後に書き込もうとした」例外を投げるため。
  it('leaves an already-answered response alone', () => {
    const res = {
      headersSent: true,
      writableEnded: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    };

    emitProxyError(res);

    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  // 【補足】WebSocket のアップグレード中は res が HTTP 応答ではなく生のソケット（writeHead を持たない）なので、
  // HTTP 応答を書こうとして例外にならないこと。
  it('does not write an HTTP response onto a websocket upgrade socket', () => {
    const res = { destroy: vi.fn() };

    expect(() => emitProxyError(res)).not.toThrow();
  });

  // A daemon that accepts the connection and then resets it is present, so
  // neither the token nor the sentence may claim nothing was listening.
  // 接続を受け付けた後にリセットするデーモンは「存在する」ので、
  // コード（token）でも文章でも「何も待ち受けていなかった」と主張してはならない。
  it.each(['ECONNRESET', 'EPIPE'])(
    'does not call a present-but-broken daemon unreachable (%s)',
    (code) => {
      const failure = daemonProxyFailure(
        'http://127.0.0.1:4170',
        Object.assign(new Error(`read ${code}`), { code }),
      );

      expect(failure.code).toBe('daemon_proxy_error');
      expect(failure.error).not.toContain('No daemon answered');
      expect(failure.error).toContain('http://127.0.0.1:4170');
      expect(failure.error).toContain(code);
    },
  );

  // The proxy sets no read timeout, so these codes all mean nothing was
  // reached: a refused/dropped connect or a failed lookup, never a daemon
  // that received the request.
  // プロキシは読み取りタイムアウトを設定していないので、これらのコードはすべて「どこにも到達しなかった」ことを意味する:
  // 接続の拒否・破棄か名前解決の失敗であり、リクエストを受け取ったデーモンではあり得ない。
  it.each([
    'ENOTFOUND',
    'EHOSTUNREACH',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENETDOWN',
    'EHOSTDOWN',
  ])('still reports an absent daemon as unreachable (%s)', (code) => {
    const failure = daemonProxyFailure(
      'http://daemon.internal:4170',
      Object.assign(new Error(`getaddrinfo ${code}`), { code }),
    );

    expect(failure.code).toBe('daemon_unreachable');
    expect(failure.error).toContain('No daemon answered');
  });
});

describe('Web Shell daemon probe address', () => {
  // http-proxy dials the protocol default when the URL carries no port, so
  // the probe must not fall back to 4170 and report a healthy daemon while
  // every proxied request fails on port 80.
  // http-proxy は URL にポートがなければプロトコルの既定ポートへ接続する。そのため probe（接続確認）が 4170 に
  // フォールバックしてはならない。そうすると、プロキシされるリクエストはすべてポート 80 で失敗しているのに、
  // デーモンは正常と報告してしまう。
  it.each([
    ['http://127.0.0.1', { host: '127.0.0.1', port: 80 }],
    ['https://daemon.internal', { host: 'daemon.internal', port: 443 }],
    ['http://127.0.0.1:4170', { host: '127.0.0.1', port: 4170 }],
    // Pinned at the call site, not only inside probeHostname.
    // probeHostname の中だけでなく、呼び出し側（probeAddress）でも IPv6 の角括弧除去を固定する。
    ['http://[::1]:51840', { host: '::1', port: 51840 }],
  ])('probes %s on the authority the proxy dials', (target, expected) => {
    expect(probeAddress(target)).toEqual(expected);
  });
});

describe('Web Shell daemon probe call site', () => {
  // 【補足】net.createConnection の代わりに注入する偽の接続関数。実際にはネットワークへ接続せず、
  // destroy/setTimeout を持つ EventEmitter を返す。vi.fn() なので呼び出し引数と回数を検証できる。
  function fakeConnect() {
    return vi.fn(() => {
      const probe = new EventEmitter() as EventEmitter & Partial<Socket>;
      probe.destroy = vi.fn();
      probe.setTimeout = vi.fn();
      return probe as unknown as Socket;
    });
  }

  // Pins probeDaemonTarget itself, not only probeAddress: reverting the
  // call site to `url.hostname` / `Number(url.port || 4170)` must go red.
  // probeAddress だけでなく probeDaemonTarget 自体を固定する: 呼び出し側を
  // `url.hostname` / `Number(url.port || 4170)` に戻したら失敗しなければならない。
  it.each([
    ['http://127.0.0.1', { host: '127.0.0.1', port: 80 }],
    ['http://[::1]:51840', { host: '::1', port: 51840 }],
  ])('dials the proxy authority for %s', (target, expected) => {
    const connect = fakeConnect();

    probeDaemonTarget(target, connect);

    expect(connect).toHaveBeenCalledExactlyOnceWith(
      expected,
      expect.any(Function),
    );
  });

  // 【補足】同じ接続先への probe はプロセス内で 1 回だけ（モジュール内の Set で記録）。
  // 複数のサーバーを同じデーモンに向けて起動しても、警告が繰り返されないようにするため。
  it('probes each target only once per process', () => {
    const connect = fakeConnect();
    const target = 'http://127.0.0.1:45999';

    probeDaemonTarget(target, connect);
    probeDaemonTarget(target, connect);

    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('Web Shell empty daemon URL', () => {
  // Launchers export QWEN_DAEMON_URL empty when no daemon is configured; the
  // dev server must still boot instead of throwing Invalid URL at load.
  // ランチャーはデーモンが未設定のとき QWEN_DAEMON_URL を空で export する。その場合でも開発サーバーは
  // 読み込み時に Invalid URL の例外を投げず、起動しなければならない。
  // 【補足】デーモン URL はモジュール読み込み時に決まるので、vi.resetModules() でキャッシュを消してから
  // vite.config を動的 import し直し、既定値 http://127.0.0.1:4170 にフォールバックすることを確認する。
  it.each(['', '   '])(
    'falls back to the default target for %j',
    async (value) => {
      vi.stubEnv('QWEN_DAEMON_URL', value);
      onTestFinished(() => vi.unstubAllEnvs());
      vi.resetModules();
      onTestFinished(() => vi.resetModules());

      const reloaded = await import('../vite.config');
      const config = (
        reloaded.default as unknown as (env: ConfigEnv) => UserConfig
      )({
        command: 'serve',
        mode: 'test',
        isSsrBuild: false,
        isPreview: false,
      });

      expect((config.server?.proxy?.['/session'] as ProxyOptions).target).toBe(
        'http://127.0.0.1:4170',
      );
    },
  );
});

describe('Web Shell daemon probe hostname', () => {
  // The launcher's `--hostname ::1` exports QWEN_DAEMON_URL=http://[::1]:<port>.
  // WHATWG URL keeps the brackets, so a raw `.hostname` hands net the literal
  // "[::1]", which fails name resolution instead of connecting.
  // ランチャーの `--hostname ::1` は QWEN_DAEMON_URL=http://[::1]:<port> を export する。
  // WHATWG URL は角括弧を残すので、`.hostname` をそのまま net に渡すと文字列 "[::1]" になり、
  // 接続ではなく名前解決の失敗になる。probeHostname() はその角括弧を外す。
  it.each([
    ['http://[::1]:51840', '::1'],
    // Node compresses an explicit long form to `[::1]` before it reaches us.
    // 省略しない長い表記も、ここに届く前に Node が `[::1]` に短縮する。
    ['http://[0:0:0:0:0:0:0:1]:51840', '::1'],
    ['http://127.0.0.1:4170', '127.0.0.1'],
    ['http://daemon.internal:8080', 'daemon.internal'],
  ])('probes %s as host %s', (target, expected) => {
    expect(probeHostname(new URL(target).hostname)).toBe(expected);
  });
});
