/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-shell-static.ts（Web Shell のフロントエンド静的ファイル配信と
// セキュリティヘッダー生成）の単体テスト。
// - 前半 'Web Shell sandbox framing': CSP（Content-Security-Policy）と Permissions-Policy の文字列生成、
//   URL クエリ `?daemon=` / `?fanout=`（接続先のリモートデーモン）を検証して connect-src に
//   追加する処理を検証する。検証を誤ると任意オリジンへの接続を許してしまうため重要。
// - 後半 'public PWA HTTP routes': 一時ディレクトリに偽のビルド成果物を作り、express アプリに
//   マウントして supertest で実際に HTTP 要求を投げ、認証前に公開されるルートと
//   キャッシュヘッダー、エラー時の挙動を検証する。
// - 本体は packages/cli/src/serve/run-qwen-serve.ts などから Web Shell 配信のために使われる。
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mountWebShellAssets,
  mountWebShellSpaFallback,
  buildWebShellCsp,
  buildWebShellPermissionsPolicy,
  remoteDaemonConnectOrigins,
  requestedDaemonParam,
  requestedFanoutParams,
} from './web-shell-static.js';

// 【補足】標準エラー出力をモックし、ファイル読込失敗時のログ内容を検証できるようにする。
const stderr = vi.hoisted(() => ({ writeStderrLine: vi.fn() }));
vi.mock('../utils/stdioHelpers.js', () => stderr);

describe('Web Shell sandbox framing', () => {
  // 【補足】既定の CSP: iframe は http/https/blob（ライブプレビューや PDF 表示用）を許可するが
  // `frame-src *` のような全許可はしない。自分自身を他サイトに埋め込ませない
  // （frame-ancestors 'none'）こと、base-uri を禁止することなども確認する。
  it('allows live previews and PDF blobs while retaining shell isolation', () => {
    const csp = buildWebShellCsp();
    expect(csp).toContain('frame-src http: https: blob:;');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("media-src 'self' data:");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:;",
    );
    expect(csp).toContain("style-src 'self' 'unsafe-inline' data:;");
    expect(csp).toContain("connect-src 'self' https://unpkg.com/@qwen-code/");
    expect(csp).not.toContain('frame-src *');
  });

  // 【補足】埋め込み元の許可リスト（例: ブラウザ拡張）を渡すと frame-ancestors に反映される。
  it('retains the explicit embedding ancestor allowlist', () => {
    const csp = buildWebShellCsp(['chrome-extension://test-extension']);
    expect(csp).toContain('frame-ancestors chrome-extension://test-extension');
    expect(csp).toContain('frame-src http: https: blob:;');
  });

  // 【補足】Permissions-Policy: カメラ・位置情報・決済は無効、マイク（音声入力用）と
  // クリップボード書き込みは自オリジンのみ許可。
  it('keeps camera, microphone, and geolocation host-blocked', () => {
    const policy = buildWebShellPermissionsPolicy();
    expect(policy).toContain('camera=()');
    expect(policy).toContain('microphone=(self)');
    expect(policy).toContain('geolocation=()');
    expect(policy).toContain('payment=()');
    expect(policy).toContain('clipboard-write=(self)');
    expect(policy).not.toContain('localhost');
  });

  // 【補足】remoteDaemonConnectOrigins() は、パス無しの http/https URL だけを受け付け、
  // HTTP 用オリジンと WebSocket 用オリジン（https→wss、http→ws）の 2 つを返す。
  // パス付き、file: スキーム、`;` を含む（CSP インジェクション）値、角括弧付き IPv6 は空配列。
  it('adds only a validated remote daemon to connect-src', () => {
    expect(
      remoteDaemonConnectOrigins('https://daemon.example.com:4170'),
    ).toEqual([
      'https://daemon.example.com:4170',
      'wss://daemon.example.com:4170',
    ]);
    expect(remoteDaemonConnectOrigins('http://127.0.0.1:4271')).toEqual([
      'http://127.0.0.1:4271',
      'ws://127.0.0.1:4271',
    ]);
    expect(remoteDaemonConnectOrigins('http://daemon.example.com')).toEqual([
      'http://daemon.example.com',
      'ws://daemon.example.com',
    ]);
    expect(
      remoteDaemonConnectOrigins('https://daemon.example.com/path'),
    ).toEqual([]);

    // The parameter is read with the client's parser, so a repeated
    // `?daemon=` is first-value-wins on both sides and the header allows the
    // value the client will actually connect to.
    //
    // 日本語
    // パラメーターはクライアントと同じパーサーで読むので、`?daemon=` が繰り返されても両側で
    // 先頭の値が採用され、ヘッダーはクライアントが実際に接続する値を許可する。
    expect(
      requestedDaemonParam(
        '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
      ),
    ).toBe('https://daemon.example.com:4170');
    expect(
      remoteDaemonConnectOrigins(
        requestedDaemonParam(
          '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
        ),
      ),
    ).toEqual([
      'https://daemon.example.com:4170',
      'wss://daemon.example.com:4170',
    ]);
    expect(
      remoteDaemonConnectOrigins(
        requestedDaemonParam('/?daemon=file%3A%2F%2F%2Ftmp%2Fdaemon'),
      ),
    ).toEqual([]);
    expect(remoteDaemonConnectOrigins(requestedDaemonParam('/'))).toEqual([]);
    expect(
      buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins(
          requestedDaemonParam(
            '/?daemon=https%3A%2F%2Fdaemon.example.com%3A4170&daemon=https%3A%2F%2Fother.example',
          ),
        ),
      ),
    ).toContain(
      "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
    );

    expect(remoteDaemonConnectOrigins('http://evil.example%3Bsandbox')).toEqual(
      [],
    );
    // A bracketed IPv6 host is not a valid CSP host-source, so it is never
    // emitted; a page served from that origin is covered by 'self'.
    // 角括弧付きの IPv6 ホストは CSP の host-source として不正なので出力しない。
    // そのオリジンから配信されたページなら 'self' で許可される。
    expect(remoteDaemonConnectOrigins('https://[::1]:4170')).toEqual([]);
    expect(
      buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins('http://evil.example;sandbox'),
      ),
    ).toBe(buildWebShellCsp());

    const csp = buildWebShellCsp(
      [],
      remoteDaemonConnectOrigins('https://daemon.example.com:4170'),
    );
    expect(csp).toContain(
      "connect-src 'self' https://daemon.example.com:4170 wss://daemon.example.com:4170",
    );
  });

  it('widens connect-src for every validated repeated fanout param', () => {
    // Multi-daemon (#13727): the page connects to the `daemon` host plus
    // every `fanout` host at once; each value passes the same validation as
    // `daemon` and repeats dedupe.
    //
    // 日本語
    // 複数デーモン対応（#13727）: ページは `daemon` のホストに加えて、すべての `fanout` ホストへ
    // 同時に接続する。各値は `daemon` と同じ検証を通り、重複は除去される。
    // 【補足】requestedFanoutParams() 自体は生の値を返し（パス付きや file: も含む）、
    // remoteDaemonConnectOrigins() の段階で不正な値が落とされることを確認している。
    const url =
      '/?daemon=https%3A%2F%2Ffocus.example.com' +
      '&fanout=https%3A%2F%2Falpha.example.com%3A4170' +
      '&fanout=http%3A%2F%2F10.0.0.2%3A4170' +
      '&fanout=https%3A%2F%2Falpha.example.com%3A4170' +
      '&fanout=https%3A%2F%2Fdaemon.example.com%2Fpath' +
      '&fanout=file%3A%2F%2F%2Ftmp';
    expect(requestedFanoutParams(url)).toEqual([
      'https://alpha.example.com:4170',
      'http://10.0.0.2:4170',
      'https://daemon.example.com/path',
      'file:///tmp',
    ]);
    const origins = [
      ...remoteDaemonConnectOrigins(requestedDaemonParam(url)),
      ...requestedFanoutParams(url).flatMap(remoteDaemonConnectOrigins),
    ];
    expect(origins).toEqual([
      'https://focus.example.com',
      'wss://focus.example.com',
      'https://alpha.example.com:4170',
      'wss://alpha.example.com:4170',
      'http://10.0.0.2:4170',
      'ws://10.0.0.2:4170',
    ]);
    const csp = buildWebShellCsp([], origins);
    expect(csp).toContain('https://focus.example.com');
    expect(csp).toContain('https://alpha.example.com:4170');
    expect(csp).toContain('ws://10.0.0.2:4170');
    expect(csp).not.toContain('daemon.example.com');
    expect(requestedFanoutParams('/')).toEqual([]);
  });

  it('never widens connect-src for a key the client parser does not report', () => {
    // `requestedDaemonParam` must agree with the client's
    // `URLSearchParams.get('daemon')` on every shape, so the emitted header can
    // never depend on how Express was configured to parse queries. The
    // bracketed rows are the ones that diverged under the old `req.query` read
    // *when the parser is qs* (`'extended'`): qs folds them into a `daemon`
    // array the client never sees. Under the shipped default (`'simple'`, Node
    // `querystring`, Express 5 — nothing in this repo sets it) they do not
    // diverge, because `req.query.daemon` is simply absent. So this table pins
    // parser-independence, not a defect in the shipped configuration;
    // `server.test.ts` drives the same shapes through a real app forced to
    // `'extended'`.
    //
    // `expected` is what the client resolves for the same URL, re-derived from
    // `URLSearchParams` below rather than trusted from this table, so the client
    // stays the oracle.
    //
    // 日本語
    // `requestedDaemonParam` はあらゆる形のクエリでクライアントの
    // `URLSearchParams.get('daemon')` と一致しなければならない。そうすれば出力するヘッダーが
    // Express のクエリパーサー設定に左右されない。角括弧付きの行は、パーサーが qs（`'extended'`）の
    // ときに旧実装（`req.query` を読む方式）で食い違っていたケースで、qs はそれらを
    // クライアントには見えない `daemon` 配列にまとめてしまう。出荷時の既定（`'simple'`、Node の
    // `querystring`、Express 5 — このリポジトリでは誰も変更していない）では `req.query.daemon` が
    // 単に存在しないので食い違わない。つまりこの表が固定しているのはパーサー非依存性であり、
    // 出荷構成の欠陥ではない。`server.test.ts` は同じ形を `'extended'` を強制した実アプリで試す。
    //
    // `expected` は同じ URL に対してクライアントが解決する値で、この表を信用するのではなく
    // 下で `URLSearchParams` から導き直す。つまりクライアント側が判定基準（oracle）であり続ける。
    const shapes: ReadonlyArray<{ url: string; expected: string | null }> = [
      // qs: { daemon: ['…4182', '…4181'] } → the old read granted 4182, but
      // the client connects to 4181, so its own target was CSP-blocked.
      // qs: { daemon: ['…4182', '…4181'] } → 旧実装は 4182 を許可したが、クライアントは
      // 4181 に接続するため、本来の接続先が CSP でブロックされていた。
      {
        url: '/?daemon[]=http%3A%2F%2Flocalhost%3A4182&daemon=http%3A%2F%2Flocalhost%3A4181',
        expected: 'http://localhost:4181',
      },
      { url: '/?daemon[]=http%3A%2F%2Flocalhost%3A4182', expected: null },
      { url: '/?daemon[0]=http%3A%2F%2Flocalhost%3A4182', expected: null },
      {
        url: '/?daemon[0]=http%3A%2F%2Flocalhost%3A4182&daemon[1]=http%3A%2F%2Flocalhost%3A4183',
        expected: null,
      },
      // A plain repeated parameter is first-value-wins on both sides.
      // 単純な繰り返しパラメーターは両側とも先頭の値が採用される。
      {
        url: '/?daemon=http%3A%2F%2Fa&daemon=http%3A%2F%2Fb',
        expected: 'http://a',
      },
      { url: '/', expected: null },
    ];
    for (const { url, expected } of shapes) {
      expect(requestedDaemonParam(url)).toBe(expected);
      // The client's own parse of the same URL is the oracle.
      // 同じ URL をクライアント自身が解析した結果が判定基準（oracle）。
      expect(
        new URL(`http://127.0.0.1:4170${url}`).searchParams.get('daemon'),
      ).toBe(expected);
      const csp = buildWebShellCsp(
        [],
        remoteDaemonConnectOrigins(requestedDaemonParam(url)),
      );
      if (expected === null) {
        expect(csp).toBe(buildWebShellCsp());
      } else {
        expect(csp).toContain(`connect-src 'self' ${expected}`);
      }
    }
    // The one shape that both granted and blocked the wrong origin: the
    // foreign origin must not appear, and the client's own target must.
    //
    // 日本語
    // 誤ったオリジンを許可し、かつ正しいオリジンをブロックしていた唯一の形。
    // 無関係なオリジンは現れてはならず、クライアント自身の接続先は現れなければならない。
    const mixed = buildWebShellCsp(
      [],
      remoteDaemonConnectOrigins(
        requestedDaemonParam(
          '/?daemon[]=http%3A%2F%2Flocalhost%3A4182&daemon=http%3A%2F%2Flocalhost%3A4181',
        ),
      ),
    );
    expect(mixed).not.toContain('4182');
    expect(mixed).toContain(
      "connect-src 'self' http://localhost:4181 ws://localhost:4181",
    );
  });
});

// 【補足】実際の express アプリでルーティングを検証するグループ。beforeEach で一時ディレクトリに
// manifest / sw.js / ハッシュ付き JS / アイコン / index.html を作ってマウントし、
// マウントされたルートに一致しない要求は 401（未認証を模擬）、例外は 500 を返すようにしておく。
// これで「認証前に返る（200）か、認証ゲートに落ちる（401）か」を区別できる。
describe('public PWA HTTP routes', () => {
  let directory: string;
  let app: express.Express;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-pwa-'));
    await mkdir(path.join(directory, 'assets'));
    await writeFile(
      path.join(directory, 'manifest.webmanifest'),
      '{"name":"Qwen Code"}',
    );
    await writeFile(
      path.join(directory, 'sw.js'),
      'self.addEventListener("fetch", () => {});',
    );
    await writeFile(
      path.join(directory, 'assets', 'index-abc12345.js'),
      'export {};',
    );
    await writeFile(path.join(directory, 'assets', 'icon-192.png'), 'icon');
    await writeFile(path.join(directory, 'assets', 'icon.svg'), '<svg/>');
    await writeFile(path.join(directory, 'assets', 'future-config.json'), '{}');
    await writeFile(
      path.join(directory, 'index.html'),
      '<!doctype html><title>Shell</title>',
    );
    app = express();
    mountWebShellAssets(app, directory);
    app.use((_req, res) => {
      res.status(401).send('Unauthorized');
    });
    app.use(
      (
        _err: Error,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(500).send('Error');
      },
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stderr.writeStderrLine.mockReset();
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】managedApp=true（マネージド版）の HTML には qwen-managed-app の meta タグを挿入し、
  // URL の daemon/fanout パラメーターは CSP に反映しない（攻撃者指定オリジンを許可しない）。
  // 通常版の HTML には meta タグが入らないことも確認する。
  it('adds the Managed marker only to Managed HTML and excludes remote daemon origins', async () => {
    await writeFile(
      path.join(directory, 'index.html'),
      '<html><head><title>Shell</title></head><body>app</body></html>',
    );
    const managed = express();
    mountWebShellAssets(managed, directory, [], false, true);
    mountWebShellSpaFallback(managed, directory, [], false, true);
    const response = await request(managed)
      .get('/?daemon=https://attacker.example&fanout=https://other.example')
      .expect(200);
    expect(response.text).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['content-security-policy']).not.toContain(
      'attacker.example',
    );
    expect(response.headers['content-security-policy']).not.toContain(
      'other.example',
    );
    const deepLink = await request(managed)
      .get('/nested-view?daemon=https://attacker.example')
      .set('Accept', 'text/html')
      .expect(200);
    expect(deepLink.text).toContain(
      '<meta name="qwen-managed-app" content="true">',
    );
    expect(deepLink.headers['content-security-policy']).not.toContain(
      'attacker.example',
    );
    const ordinary = await request(app).get('/').expect(200);
    expect(ordinary.text).not.toContain('qwen-managed-app');
  });

  // 【補足】デスクトップ中継（127.0.0.1:47821）への接続許可は、オプトイン時だけ connect-src に
  // 入ることを、ルート・セッション・未知ページ（SPA フォールバック）の各 HTML で検証する。
  it.each([false, true])(
    'limits desktop relay CSP to the opt-in endpoint (enabled=%s)',
    async (enabled) => {
      const shell = express();
      mountWebShellAssets(shell, directory, [], enabled);
      mountWebShellSpaFallback(shell, directory, [], enabled);
      for (const route of ['/', '/session/test', '/unknown-page']) {
        const response = await request(shell)
          .get(route)
          .set('Accept', 'text/html')
          .expect(200);
        const directives =
          response.headers['content-security-policy'].split('; ');
        expect(
          directives.find((directive: string) =>
            directive.startsWith('connect-src '),
          ),
        ).toBe(
          enabled
            ? "connect-src 'self' http://127.0.0.1:47821 https://unpkg.com/@qwen-code/"
            : "connect-src 'self' https://unpkg.com/@qwen-code/",
        );
      }
    },
  );

  // 【補足】マニフェストはトークン無しで正しい Content-Type で返り、no-cache（毎回再検証）で
  // ETag による 304 応答が効くことを検証する。
  it.each(['/manifest.webmanifest', '/MANIFEST.WEBMANIFEST/'])(
    'serves %s without a token and permits revalidation',
    async (url) => {
      const response = await request(app).get(url).expect(200);
      expect(response.headers['content-type']).toContain(
        'application/manifest+json',
      );
      expect(JSON.parse(response.text)).toEqual({ name: 'Qwen Code' });
      expect(response.headers['cache-control']).toBe('no-cache');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      await request(app).head(url).expect(200);
      await request(app)
        .get(url)
        .set('If-None-Match', response.headers['etag'])
        .expect(304);
    },
  );

  // 【補足】サービスワーカーはサイト全体を制御できるよう Service-Worker-Allowed: / を付けて返す。
  it('serves a root worker with the correct type and scope', async () => {
    const response = await request(app).get('/sw.js').expect(200);
    expect(response.headers['content-type']).toContain(
      'application/javascript',
    );
    expect(response.headers['service-worker-allowed']).toBe('/');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.text).toContain('addEventListener');
  });

  // 【補足】ファイル名にハッシュを含むビルド成果物は内容が変わらないので immutable で長期キャッシュ、
  // ハッシュの無いアイコン等は差し替わりうるので no-cache にする。
  it('revalidates unhashed icons but keeps hashed build assets immutable', async () => {
    expect(
      (await request(app).get('/assets/icon.svg').expect(200)).headers[
        'cache-control'
      ],
    ).toBe('no-cache');
    expect(
      (await request(app).get('/assets/icon-192.png').expect(200)).headers[
        'cache-control'
      ],
    ).toBe('no-cache');
    expect(
      (await request(app).get('/assets/index-abc12345.js').expect(200)).headers[
        'cache-control'
      ],
    ).toContain('immutable');
    expect(
      (await request(app).get('/assets/future-config.json').expect(200))
        .headers['cache-control'],
    ).toBe('no-cache');
  });

  // 【補足】PWA ファイルが存在しないときは SPA の HTML やエラーハンドラーの 500 ではなく、
  // プレーンテキストの 404 を返す（ブラウザが HTML を JS/JSON として解釈しないように）。
  it.each(['/sw.js', '/manifest.webmanifest'])(
    'returns 404, not HTML or a catch-all 500, when %s is absent',
    async (url) => {
      await rm(path.join(directory, url.slice(1)));
      const response = await request(app).get(url).expect(404);
      expect(response.headers['content-type']).toContain('text/plain');
      expect(response.text).toBe('Not found');
    },
  );

  // 【補足】sendFile が権限エラーで失敗した場合、500 を返し、標準エラーにルート名と
  // 元のエラー内容を含むログを出すことを検証する（express.response.sendFile をスパイで差し替え）。
  it('logs a route-specific error when a PWA file cannot be read', async () => {
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      ...args: unknown[]
    ) {
      const callback = args.at(-1) as (
        error: Error & { status: number },
      ) => void;
      callback(
        Object.assign(new Error('EACCES: permission denied'), { status: 403 }),
      );
      return this;
    });

    await request(app)
      .get('/sw.js')
      .expect(500, 'Failed to load Web Shell asset');
    expect(stderr.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('/sw.js'),
    );
    expect(stderr.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('EACCES: permission denied'),
    );
  });

  // 【補足】SPA のページパスは HTML 要求（Accept: text/html）の GET/HEAD のみ認証前に返し、
  // JSON 要求・POST・下位パスは 401（認証ゲート）に落ちることを検証する。
  it.each([
    '/plugins',
    '/channels',
    '/live',
    '/scheduled-tasks',
    '/pr-watches',
    '/goals',
    '/artifacts',
    '/settings',
  ])(
    'serves public document %s but leaves API requests protected',
    async (route) => {
      await request(app)
        .get(route)
        .set('Accept', 'text/html')
        .expect(200)
        .expect(/<title>Shell/);
      await request(app)
        .head(`${route}/`)
        .set('Accept', 'text/html')
        .expect(200);
      await request(app)
        .get(route)
        .set('Accept', 'application/json')
        .expect(401);
      await request(app).post(route).set('Accept', 'text/html').expect(401);
      await request(app)
        .get(`${route}/data`)
        .set('Accept', 'text/html')
        .expect(401);
    },
  );

  // 【補足】API ルート、公開ファイルへの POST、公開ファイルの下位パスは認証が必要なまま。
  it('retains authentication for API requests and writes', async () => {
    await request(app).get('/capabilities').expect(401);
    await request(app).post('/sw.js').expect(401);
    await request(app).post('/manifest.webmanifest').expect(401);
    await request(app).get('/sw.js/extra').expect(401);
  });
});
