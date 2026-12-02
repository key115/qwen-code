/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { readFile } from 'node:fs/promises';
import express from 'express';
import type { Application, NextFunction, Request, Response } from 'express';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { isServeDebugMode } from './debug-mode.js';
import {
  isDocumentNavigation,
  WEB_SHELL_PWA_ASSETS,
  WEB_SHELL_PAGE_PATHS,
} from './web-shell-preauth.js';
export { resolveWebShellDir } from './web-shell-resolver.js';

// 【補足】このファイルの役割: qwen serve（デーモン）が Web Shell（ブラウザ UI）の HTML と
// 静的アセットを配信するための express ルート登録と、セキュリティヘッダー（CSP、
// Permissions-Policy、X-Frame-Options 等）の組み立てを行う。
// - 主な呼び出し元: serve/server.ts（mountWebShellAssets / mountWebShellSpaFallback）、
//   serve/managed-web-serve.ts（mountWebShellAssets）。
// - 認証前に応答してよいかの判定は ./web-shell-preauth.ts、アセット置き場の探索は
//   ./web-shell-resolver.ts に分離されている（ここから再エクスポート）。

/**
 * Content-Security-Policy for the Web Shell HTML shell.
 *
 * Deliberately looser than a `default-src 'none'` static page: the real
 * UI loads same-origin module scripts plus the inline performance.measure
 * patch baked into `index.html`, runs shiki/mermaid (eval + wasm + blob
 * workers), pulls katex fonts/images as `data:`, and streams SSE
 * (`connect-src 'self'` plus the validated `?daemon=` origin from
 * `remoteDaemonConnectOrigins`; the client asks before connecting to an origin
 * it has not used). `frame-ancestors 'none'` + `X-Frame-Options: DENY`
 * still block clickjacking. Tightening `script-src` (drop `'unsafe-inline'`
 * via a hash, externalise the inline patch) is a follow-up, not a blocker for
 * a loopback-default local tool.
 *
 * 日本語
 * Web Shell の HTML シェル用 Content-Security-Policy（CSP）。
 *
 * `default-src 'none'` の静的ページより意図的に緩くしてある。実際の UI は、同一オリジンの
 * モジュールスクリプトに加えて `index.html` に埋め込まれたインラインの performance.measure
 * パッチを読み込み、shiki/mermaid（eval + wasm + blob ワーカー）を実行し、katex の
 * フォント/画像を `data:` で取得し、SSE をストリーム受信する（`connect-src 'self'` に加え、
 * `remoteDaemonConnectOrigins` で検証済みの `?daemon=` オリジン。クライアントは未使用の
 * オリジンへ接続する前にユーザーに確認する）。`frame-ancestors 'none'` +
 * `X-Frame-Options: DENY` で引き続きクリックジャッキングは防ぐ。`script-src` の強化
 * （ハッシュで `'unsafe-inline'` を外す、インラインパッチを外部化する）は今後の課題であり、
 * 既定でループバック（127.0.0.1）にバインドするローカルツールにとっては阻害要因ではない。
 *
 * 【補足】ここには connect-src / frame-src / frame-ancestors を含めず、
 * buildWebShellCsp() がリクエストごとに追加する。
 */
const WEB_SHELL_CSP_DIRECTIVES = [
  "default-src 'self'",
  // Export previews embed SRI-verified assets as data URLs; child frames stay offline.
  // エクスポートのプレビューは SRI（Subresource Integrity）検証済みのアセットを data URL として
  // 埋め込む。子フレームはオフラインのまま（外部通信しない）。
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:",
  "style-src 'self' 'unsafe-inline' data:",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "media-src 'self' data:",
  "worker-src 'self' blob:",
  // base-uri does NOT fall back to default-src; lock it so an injected <base>
  // (the SPA renders AI-generated markdown) cannot repoint relative URLs to an
  // attacker origin.
  // base-uri は default-src にフォールバックしない。そのため明示的に固定し、注入された <base>
  // （SPA は AI が生成した markdown を描画する）が相対 URL を攻撃者のオリジンへ向け直せないようにする。
  "base-uri 'none'",
];

// 【補足】Permissions-Policy ヘッダーの値。ブラウザ機能の利用可否を宣言する。
// `()` は全面禁止、`(self)` は同一オリジンのみ許可。マイクは音声入力（voice-ws.ts 経由の
// 文字起こし）のため同一オリジンに許可している。
export function buildWebShellPermissionsPolicy(): string {
  return [
    'camera=()',
    'microphone=(self)',
    'geolocation=()',
    'payment=()',
    'clipboard-write=(self)',
  ].join(', ');
}

/**
 * Build the Web Shell CSP. `frame-ancestors` defaults to `'none'` (the caller
 * also sets `X-Frame-Options: DENY`) to block clickjacking. When the daemon is
 * started with `--allow-origin chrome-extension://<id>`, those extension
 * origins are allowed to frame the shell so the extension can host the UI in a
 * Chrome side panel (issue #5626); X-Frame-Options is dropped in that case
 * since it can't express an allowlist.
 *
 * 日本語
 * Web Shell の CSP を組み立てる。`frame-ancestors` の既定は `'none'`（呼び出し側も
 * `X-Frame-Options: DENY` を設定）で、クリックジャッキングを防ぐ。デーモンが
 * `--allow-origin chrome-extension://<id>` 付きで起動された場合は、その拡張機能の
 * オリジンにシェルの埋め込み（iframe 化）を許可し、拡張機能が Chrome のサイドパネルで
 * UI をホストできるようにする（issue #5626）。その場合 X-Frame-Options は許可リストを
 * 表現できないので送らない。
 *
 * 【補足】connectOrigins は connect-src（fetch/SSE/WebSocket の接続先）に追加するオリジン。
 * `https://unpkg.com/@qwen-code/` は常に許可されている（パッケージ配布物の取得用【推測】）。
 */
export function buildWebShellCsp(
  frameAncestors: readonly string[] = [],
  connectOrigins: readonly string[] = [],
): string {
  const fa = frameAncestors.length
    ? `frame-ancestors ${frameAncestors.join(' ')}`
    : "frame-ancestors 'none'";
  // PDF attachments use blob URLs; live previews pin their own child source.
  // PDF 添付は blob URL を使う。ライブプレビューは自身の子フレームの読み込み元を固定する。
  const frameSrc = 'frame-src http: https: blob:';
  const connectSrc = [
    "connect-src 'self'",
    ...connectOrigins,
    'https://unpkg.com/@qwen-code/',
  ].join(' ');
  return [...WEB_SHELL_CSP_DIRECTIVES, connectSrc, frameSrc, fa].join('; ');
}

/**
 * The `?daemon=` value read with the client's parser instead of `req.query`.
 *
 * Hardening against a configuration dependency, not a fix for a live defect.
 * Express 5 defaults `query parser` to `'simple'` (Node's `querystring`) and
 * nothing in this repo ever sets it, so `req.query['daemon']` never saw the
 * bracket folding `qs` produces and the previous read agreed with the client on
 * every shape a browser can send. Under `'extended'` it did not: `qs` folds
 * `?daemon[]=x` into `{ daemon: ['x'] }`, a key the client's
 * `URLSearchParams.get('daemon')` never reports, so taking `raw[0]` granted
 * `connect-src` for an origin the client never parsed — and for
 * `?daemon[]=A&daemon=B` it granted A while the client connected to B, leaving
 * the client's own target CSP-blocked. Measured over 38 query strings against
 * real sockets: 18 divergences under `extended`, 0 under `simple`, 0 after this
 * change under either. Reading the raw query with the client's own parser drops
 * the dependency on that setting altogether.
 *
 * 日本語
 * `?daemon=` の値を、`req.query` ではなくクライアントと同じパーサーで読み取る。
 *
 * これは設定への依存に対する堅牢化であり、現存する不具合の修正ではない。
 * Express 5 は `query parser` の既定が `'simple'`（Node の `querystring`）で、本リポジトリは
 * これを一切設定していないので、`req.query['daemon']` が `qs` の角括弧折り畳みを目にする
 * ことはなく、以前の読み方でもブラウザが送りうるあらゆる形でクライアントと一致していた。
 * しかし `'extended'` では一致しなかった: `qs` は `?daemon[]=x` を `{ daemon: ['x'] }` に
 * 折り畳むが、クライアントの `URLSearchParams.get('daemon')` はこのキーを返さないため、
 * `raw[0]` を採用するとクライアントが解析していないオリジンに `connect-src` を許可して
 * しまう — さらに `?daemon[]=A&daemon=B` では A を許可しつつクライアントは B に接続し、
 * クライアント自身の接続先が CSP でブロックされる。実ソケットに対し 38 種のクエリ文字列で
 * 測定した結果: `extended` で 18 件の食い違い、`simple` で 0 件、この変更後はどちらでも 0 件。
 * クライアント自身のパーサーで生のクエリを読むことで、この設定への依存を完全に取り除く。
 *
 * 【補足】`?daemon=` は Web Shell が別ホストのデーモンに接続するためのパラメーター。
 * 値の検証は remoteDaemonConnectOrigins() が行う。
 */
export function requestedDaemonParam(originalUrl: string): string | null {
  const queryStart = originalUrl.indexOf('?');
  return new URLSearchParams(
    queryStart === -1 ? '' : originalUrl.slice(queryStart + 1),
  ).get('daemon');
}

/**
 * Repeated `?fanout=` values naming extra daemons the page connects to
 * simultaneously (multi-daemon view, #13727). Read with the client's own
 * parser for the same reasons as `requestedDaemonParam`; `getAll` keeps every
 * repeated value, and each value is validated individually by
 * `remoteDaemonConnectOrigins`.
 *
 * 日本語
 * ページが同時に接続する追加デーモンを指定する、繰り返し可能な `?fanout=` の値
 * （マルチデーモン表示、#13727）。`requestedDaemonParam` と同じ理由でクライアント自身の
 * パーサーで読む。`getAll` で繰り返された値をすべて保持し、各値は
 * `remoteDaemonConnectOrigins` で個別に検証される。
 * 【補足】`[...new Set(values)]` は重複除去のイディオム（順序は最初の出現順で保たれる）。
 */
export function requestedFanoutParams(originalUrl: string): string[] {
  const queryStart = originalUrl.indexOf('?');
  const values = new URLSearchParams(
    queryStart === -1 ? '' : originalUrl.slice(queryStart + 1),
  ).getAll('fanout');
  return [...new Set(values)];
}

// 【補足】クエリで指定されたリモートデーモン URL を検証し、CSP の connect-src に追加する
// オリジン（http(s) と、対応する ws(s)）を返す。次のいずれかに当たれば空配列（許可しない）:
// - http/https 以外、ユーザー名/パスワード付き、パスが `/` 以外、クエリ/フラグメント付き
// - ホスト名に CSP ヘッダーを壊しうる文字（空白や `;` 等）が含まれる
// - 角括弧付き IPv6 ホスト（下記コメント参照）
// - URL として解析できない（new URL が例外を投げる）
// CSP ヘッダー注入（任意のディレクティブを差し込まれること）を防ぐための厳格な検証。
export function remoteDaemonConnectOrigins(value: string | null): string[] {
  if (!value) return [];
  try {
    const url = new URL(value);
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !/^[a-z0-9._\-[\]:]+$/iu.test(url.hostname)
    ) {
      return [];
    }
    // A bracketed IPv6 host is not a valid CSP host-source (CSP3 host-part
    // excludes '[', ']' and ':'). The invalid source expression is ignored
    // while the rest of connect-src stays in effect, so it cannot grant the
    // connection. The client gate rejects a remote bracketed target for the
    // same reason; when the page itself is served from that origin, 'self'
    // already covers the connection.
    // 角括弧付きの IPv6 ホストは CSP の host-source として有効でない（CSP3 の host-part は
    // '['、']'、':' を含まない）。無効なソース式は無視され、connect-src の残りは有効なままなので、
    // これで接続が許可されることはない。クライアント側のゲートも同じ理由でリモートの角括弧付き
    // 接続先を拒否する。ページ自体がそのオリジンから配信されている場合は 'self' がすでに接続を許可している。
    if (url.hostname.startsWith('[')) return [];
    const websocket = new URL(url.origin);
    websocket.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return [url.origin, websocket.origin];
  } catch {
    return [];
  }
}

/** Default (no-framing) Web Shell CSP. （既定の（iframe 埋め込み不可の）Web Shell CSP） */
export const WEB_SHELL_CSP = buildWebShellCsp();

// The pre-auth discriminators live in the dependency-light
// `web-shell-preauth.ts` so the serve fast-path static closure
// (`server/self-origin.ts`) can use them without eagerly loading this
// module's express-static/CSP machinery. Re-exported here because this
// module remains their canonical import for the runtime app.
//
// 日本語
// 認証前判定関数は依存の少ない `web-shell-preauth.ts` に置いてあり、serve の高速パス用
// 静的クロージャ（`server/self-origin.ts`）が本モジュールの express-static/CSP の仕組みを
// 先行ロードせずに使えるようにしている。実行時アプリにとっての正式な import 元は
// 引き続き本モジュールなので、ここで再エクスポートする。
export {
  isDocumentNavigation,
  isPreAuthWebShellRequest,
} from './web-shell-preauth.js';

/**
 * Build the `index.html` responder for a Web Shell dir. Sets the security
 * headers + a no-cache policy (a redeploy changes the hashed asset names
 * index.html references, so a stale shell would point at missing chunks; the
 * asset files themselves are immutable).
 *
 * 日本語
 * Web Shell ディレクトリ用の `index.html` 応答関数を作る。セキュリティヘッダーと
 * no-cache ポリシーを設定する（再デプロイで index.html が参照するハッシュ付きアセット名が
 * 変わるため、古いシェルがキャッシュされると存在しないチャンクを指してしまう。
 * アセットファイル自体は不変）。
 *
 * 【補足】引数:
 * - frameAncestors: iframe 埋め込みを許可するオリジン（Chrome 拡張機能など）
 * - desktopRelayEnabled: true ならデスクトップ中継（127.0.0.1:47821）への接続を CSP で許可
 * - managedApp: true なら管理アプリモード。リモートデーモン接続を許可せず、HTML に
 *   `<meta name="qwen-managed-app">` を差し込んで返す（クライアントにモードを伝えるため）
 */
function createSendIndex(
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): (req: Request, res: Response) => void {
  const indexPath = path.join(webShellDir, 'index.html');
  return (req: Request, res: Response): void => {
    const csp = buildWebShellCsp(frameAncestors, [
      ...(!managedApp
        ? [
            ...remoteDaemonConnectOrigins(
              requestedDaemonParam(req.originalUrl),
            ),
            ...requestedFanoutParams(req.originalUrl).flatMap(
              remoteDaemonConnectOrigins,
            ),
          ]
        : []),
      ...(desktopRelayEnabled ? ['http://127.0.0.1:47821'] : []),
    ]);
    res
      .status(200)
      .set('Content-Security-Policy', csp)
      .set('X-Content-Type-Options', 'nosniff')
      .set('Referrer-Policy', 'no-referrer')
      .set(
        // `microphone=(self)` lets the same-origin Web Shell document request
        // the mic for voice dictation (the prompt won't even appear under an
        // empty `microphone=()` allowlist). Camera/geolocation stay disabled:
        // the MCP App inner iframe is opaque-origin, so those grants cannot
        // work there, and this header also blocks delegating them to the
        // cross-origin sandbox.
        // `microphone=(self)` により、同一オリジンの Web Shell 文書が音声入力のためにマイクを
        // 要求できる（`microphone=()` の空の許可リストだとプロンプトすら表示されない）。
        // カメラ/位置情報は無効のまま: MCP App の内側 iframe は不透明オリジン（opaque origin）
        // なのでそこでは許可が機能せず、このヘッダーはクロスオリジンのサンドボックスへの
        // 委譲もブロックする。
        'Permissions-Policy',
        buildWebShellPermissionsPolicy(),
      )
      .set('Cache-Control', 'no-cache');
    // X-Frame-Options can't express an allowlist, so only send the hard DENY
    // when no extension is permitted to frame the shell; otherwise CSP
    // frame-ancestors (set above) governs framing.
    // X-Frame-Options は許可リストを表現できないので、シェルの埋め込みを許可された拡張機能が
    // 無いときだけ厳格な DENY を送る。それ以外は（上で設定した）CSP の frame-ancestors が埋め込みを制御する。
    if (frameAncestors.length === 0) {
      res.set('X-Frame-Options', 'DENY');
    }
    // 【補足】管理アプリモードでは HTML を読み込み、</head> の直前に meta タグを挿入して返す。
    // `void` は Promise を意図的に待たない（fire-and-forget）ことを示す。
    if (managedApp) {
      void readFile(indexPath, 'utf8')
        .then((html) => {
          res
            .type('html')
            .send(
              html.replace(
                /<\/head>/iu,
                '<meta name="qwen-managed-app" content="true"></head>',
              ),
            );
        })
        .catch(() => {
          if (!res.headersSent) {
            res.status(500).type('text/plain').send('Failed to load Web Shell');
          } else {
            res.end();
          }
        });
      return;
    }
    // `dotfiles: 'allow'` is required because the resolved path may pass
    // through a dotfile directory (e.g. ~/.nvm/.../web-shell/index.html).
    // The `send` library defaults to 'ignore' which returns a 404 for any
    // path containing a segment starting with '.', breaking users who
    // installed qwen via nvm.
    // `dotfiles: 'allow'` が必要なのは、解決済みパスがドットで始まるディレクトリを通る場合が
    // あるため（例: ~/.nvm/.../web-shell/index.html）。`send` ライブラリの既定は 'ignore' で、
    // '.' で始まるセグメントを含むパスには 404 を返すため、nvm で qwen をインストールした
    // ユーザーで動かなくなってしまう。
    res.sendFile(
      indexPath,
      { cacheControl: false, dotfiles: 'allow' },
      (err) => {
        if (!err) return;
        // Log filesystem failures so an operator can see why the shell stopped
        // loading (EACCES/ESTALE on a network mount, a permissions change, or
        // a partial deploy).
        // ファイルシステムの失敗をログに出し、シェルが読み込めなくなった理由を運用者が
        // 確認できるようにする（ネットワークマウント上の EACCES/ESTALE、権限変更、
        // 不完全なデプロイなど）。
        writeStderrLine(
          `qwen serve: Web Shell index send failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!res.headersSent) {
          res.status(500).type('text/plain').send('Failed to load Web Shell');
        } else {
          // Failed mid-stream (truncated/corrupt index.html): end the
          // half-written response instead of leaving the client on a 200 with a
          // partial body.
          // ストリーム途中で失敗した（index.html が途中で切れた/壊れた）場合は、書きかけの
          // レスポンスを終了させ、クライアントが 200 と不完全な本文のまま待たされないようにする。
          res.end();
        }
      },
    );
  };
}

/**
 * Mount the Web Shell static assets BEFORE `bearerAuth`. The shell carries no
 * secrets and a browser cannot attach an `Authorization` header to a
 * `<script src>` subresource or an address-bar navigation, so gating these
 * would just break the UI. The front-end's own API calls still carry the
 * bearer via `getDaemonAuthHeaders()`.
 *
 *  - `GET /assets/*` — hashed, immutable build chunks (long-cache).
 *  - `GET /` — the HTML shell, always (so `curl /` shows the UI too).
 *  - `GET /session/:id` and exact page paths in `WEB_SHELL_PAGE_PATHS`
 *    document navigations — the HTML shell, so a browser
 *    refresh can load before the front-end adds its bearer header.
 *  - `GET /manifest.webmanifest` and `GET /sw.js` — public PWA metadata and
 *    the origin-scoped worker, revalidated on every request.
 *
 * `GET /mcp-app-sandbox` is a separate pre-auth route mounted by
 * `mountMcpAppSandbox` (the iframe proxy, not the shell HTML).
 *
 * `isPreAuthWebShellRequest` encodes this same surface for the
 * deferred-runtime gate; keep the two in sync.
 *
 * Caller must have already verified `webShellDir` exists.
 *
 * 日本語
 * Web Shell の静的アセットを `bearerAuth` より前にマウントする。シェルは秘密情報を含まず、
 * ブラウザは `<script src>` のサブリソースやアドレスバー遷移に `Authorization` ヘッダーを
 * 付けられないため、これらに認証をかけても UI が壊れるだけである。フロントエンド自身の
 * API 呼び出しは引き続き `getDaemonAuthHeaders()` で bearer を付ける。
 *
 *  - `GET /assets/*` — ハッシュ付きの不変なビルドチャンク（長期キャッシュ）。
 *  - `GET /` — 常に HTML シェル（`curl /` でも UI が表示される）。
 *  - `GET /session/:id` と `WEB_SHELL_PAGE_PATHS` の完全一致ページパスへの
 *    文書ナビゲーション — HTML シェル。フロントエンドが bearer ヘッダーを付ける前の
 *    ブラウザのリロードでも読み込めるようにする。
 *  - `GET /manifest.webmanifest` と `GET /sw.js` — 公開 PWA メタデータとオリジン単位の
 *    サービスワーカー。毎回再検証される。
 *
 * `GET /mcp-app-sandbox` は `mountMcpAppSandbox` がマウントする別の認証前ルート
 * （シェル HTML ではなく iframe プロキシ）。
 *
 * `isPreAuthWebShellRequest` は遅延ランタイムゲート向けにこれと同じ範囲を表現している。
 * 両者を同期させること。
 *
 * 呼び出し側は `webShellDir` の存在を確認済みであること。
 *
 * 【補足】express ではミドルウェア/ルートは登録順に評価されるため、「bearerAuth より前に
 * 登録する」ことがそのまま「認証なしで応答する」ことを意味する（server.ts 側の登録順に依存）。
 */
export function mountWebShellAssets(
  app: Application,
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): void {
  const sendIndex = createSendIndex(
    webShellDir,
    frameAncestors,
    desktopRelayEnabled,
    managedApp,
  );
  app.use(
    '/assets',
    express.static(path.join(webShellDir, 'assets'), {
      index: false,
      maxAge: 0,
      setHeaders(res, filePath) {
        const fileName = path.basename(filePath);
        // Vite content hashes are the only safe basis for immutable caching.
        // Future unhashed assets therefore revalidate by default instead of
        // silently inheriting a one-year lifetime.
        // 不変キャッシュの安全な根拠になるのは Vite のコンテンツハッシュだけ。そのため将来
        // ハッシュの無いアセットが追加されても、黙って 1 年のキャッシュ期間を引き継ぐのではなく
        // 既定で再検証させる。
        // 【補足】正規表現は「-（8 文字以上の英数字等）.拡張子」で終わるファイル名
        // （例: index-AbC123xy.js）をハッシュ付きとみなす。
        const contentAddressed = /-[a-zA-Z0-9_-]{8,}\.[^.]+$/u.test(fileName);
        res.setHeader(
          'Cache-Control',
          contentAddressed ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    }),
  );
  // A request still under /assets here is a missing chunk (e.g. a stale hashed
  // name after a redeploy) — return a clean 404 rather than letting it reach
  // the SPA fallback, which would answer a browser nav to /assets/<anything>
  // with a 200 index.html. (express.static's own `fallthrough: false` can't be
  // used: it forwards a 404 error to the catch-all error handler, which turns
  // it into a 500.)
  // ここに来てもまだ /assets 配下のリクエストは、存在しないチャンク（例: 再デプロイ後の古い
  // ハッシュ名）である。SPA フォールバックに到達させず、きれいな 404 を返す（フォールバックは
  // ブラウザの /assets/<任意> への遷移に 200 の index.html を返してしまう）。
  // （express.static 自身の `fallthrough: false` は使えない: 404 エラーを末尾の共通
  // エラーハンドラーへ渡し、そこで 500 に変わってしまうため。）
  app.use('/assets', (req: Request, res: Response) => {
    // Quiet by default (a redeploy can briefly 404 many stale chunks); surface
    // it under serve debug mode so a white-screen shell has a diagnostic trail.
    // 既定では静かにする（再デプロイ直後は古いチャンクが一時的に大量に 404 になりうる）。
    // serve のデバッグモードでは出力し、画面が真っ白になったシェルの診断手がかりを残す。
    if (isServeDebugMode()) {
      writeStderrLine(
        `qwen serve: Web Shell asset not found: ${req.originalUrl}`,
      );
    }
    res.status(404).type('text/plain').send('Not found');
  });
  app.get('/', (req: Request, res: Response) => sendIndex(req, res));
  app.get(
    [...WEB_SHELL_PAGE_PATHS, '/session/:id'],
    (req: Request, res: Response, next: NextFunction) => {
      if (!isDocumentNavigation(req)) return next();
      sendIndex(req, res);
    },
  );
  // Process-global public PWA files carry no daemon credentials or workspace data.
  // プロセス全体で共通の公開 PWA ファイルで、デーモンの認証情報もワークスペースのデータも含まない。
  // 【補足】for...of と分割代入で各アセット定義（route, contentType, serviceWorkerAllowed）を取り出し、
  // それぞれにルートを登録する。sendFile の失敗は 404（ファイル無し）と 500（その他）に分けて応答する。
  for (const {
    route,
    contentType,
    serviceWorkerAllowed,
  } of WEB_SHELL_PWA_ASSETS) {
    app.get(route, (_req: Request, res: Response) => {
      res
        .set('Content-Type', contentType)
        .set('Cache-Control', 'no-cache')
        .set('X-Content-Type-Options', 'nosniff');
      if (serviceWorkerAllowed) res.set('Service-Worker-Allowed', '/');
      res.sendFile(
        path.join(webShellDir, route.slice(1)),
        { cacheControl: false, dotfiles: 'allow' },
        (err) => {
          if (!err) return;
          if (res.headersSent) {
            res.end();
            return;
          }
          const status = 'status' in err && err.status === 404 ? 404 : 500;
          if (status === 500) {
            writeStderrLine(
              `qwen serve: Web Shell asset send failed (${route}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          res
            .status(status)
            .type('text/plain')
            .send(
              status === 404 ? 'Not found' : 'Failed to load Web Shell asset',
            );
        },
      );
    });
  }
}

/**
 * Mount the SPA deep-link fallback for routes not explicitly mounted above.
 * Registered AFTER all API routes — just before the error handler — so real
 * routes, INCLUDING their `bearerAuth` 401s, always win and only genuine 404
 * misses fall through to the shell.
 *
 * This is what keeps a token-gated daemon honest: a navigation with an
 * attacker-controlled `Accept: text/html` to an authed route (e.g.
 * `/capabilities`, `/health` on a non-loopback bind) hits that route's real
 * response / 401, not this shell. Because real routes run first, no per-path
 * denylist is needed. The exceptions are exact page and `/session/:id` document
 * navigations, which `mountWebShellAssets` claims BEFORE auth so a browser
 * refresh can load the shell. That stays safe because the route matches a
 * exact page or single session path segment, serves only document navigations,
 * and never claims JSON API fetches (including `/goals`). API subpaths like
 * `/session/:id/status` still hit `bearerAuth`.
 *
 * Only GET/HEAD document navigations are claimed; API fetches send
 * `Accept: application/json`, fail `isDocumentNavigation`, and fall through to
 * the standard JSON 404.
 *
 * 日本語
 * 上で明示的にマウントしていないルート向けに、SPA のディープリンク用フォールバックを
 * マウントする。すべての API ルートの後 — エラーハンドラーの直前 — に登録するので、
 * 実在するルートは（その `bearerAuth` による 401 も含めて）常に優先され、本当に 404 となる
 * リクエストだけがシェルに落ちてくる。
 *
 * これがトークン保護されたデーモンを健全に保つ仕組みである: 攻撃者が制御する
 * `Accept: text/html` 付きで認証必須ルート（例: 非ループバックにバインドした場合の
 * `/capabilities`、`/health`）へ遷移しても、このシェルではなくそのルートの本来の応答 / 401 に
 * 当たる。実ルートが先に実行されるので、パスごとの拒否リストは不要。例外は完全一致ページと
 * `/session/:id` への文書ナビゲーションで、これらはブラウザのリロードでシェルを読めるよう
 * `mountWebShellAssets` が認証より前に引き受ける。それでも安全なのは、ルートが完全一致の
 * ページか単一のセッションパスセグメントにしか一致せず、文書ナビゲーションにしか応答せず、
 * JSON API の fetch（`/goals` を含む）を決して引き受けないためである。`/session/:id/status`
 * のような API サブパスは引き続き `bearerAuth` に当たる。
 *
 * 引き受けるのは GET/HEAD の文書ナビゲーションだけ。API の fetch は
 * `Accept: application/json` を送るので `isDocumentNavigation` を通らず、標準の JSON 404 に落ちる。
 */
export function mountWebShellSpaFallback(
  app: Application,
  webShellDir: string,
  frameAncestors: readonly string[] = [],
  desktopRelayEnabled = false,
  managedApp = false,
): void {
  const sendIndex = createSendIndex(
    webShellDir,
    frameAncestors,
    desktopRelayEnabled,
    managedApp,
  );
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!isDocumentNavigation(req)) return next();
    // Debug-only: lets an operator see deep-link navigations falling through to
    // the shell vs. hitting real routes (routing-misconfig / proxy diagnosis).
    // デバッグ時のみ: ディープリンク遷移がシェルに落ちたのか実ルートに当たったのかを運用者が
    // 確認できるようにする（ルーティング設定ミスやプロキシの診断用）。
    if (isServeDebugMode()) {
      writeStderrLine(
        `qwen serve: Web Shell SPA fallback served for ${req.method} ${req.originalUrl}`,
      );
    }
    sendIndex(req, res);
  });
}
