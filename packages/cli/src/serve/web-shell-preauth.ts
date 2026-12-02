/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証（Bearer トークン）より前に応答してよい Web Shell
// リクエストかどうかを判定する述語（predicate）群。
// - ブラウザのアドレスバー遷移などは Authorization ヘッダーを付けられないため、
//   シェルの HTML や静的アセットは認証前に返す必要がある。
// - 主な呼び出し元: serve/server/self-origin.ts、serve/web-shell-static.ts（ここから再エクスポートされ、
//   serve/run-qwen-serve.ts はその再エクスポート経由で isPreAuthWebShellRequest を使う）。
import type { Request } from 'express';
import { WEB_SHELL_PWA_ASSETS } from '@qwen-code/sdk/daemon';

export { WEB_SHELL_PWA_ASSETS } from '@qwen-code/sdk/daemon';

/**
 * Dependency-light home of the pre-auth Web Shell request discriminators.
 *
 * `web-shell-static.ts` owns the express static mounting and CSP machinery;
 * these predicates are also needed by the serve fast-path static closure
 * (`server/self-origin.ts`), which must not eagerly load that machinery —
 * see the import-boundary guards in `fast-path.test.ts`. This module is
 * re-exported from `web-shell-static.ts`, which remains the canonical
 * import for the runtime app.
 *
 * 日本語
 * 認証前（pre-auth）の Web Shell リクエスト判定関数を、依存の少ない形でまとめた置き場。
 *
 * `web-shell-static.ts` は express の静的ファイル配信と CSP（Content Security Policy）
 * の仕組みを担う。一方これらの判定関数は serve の高速パス用静的クロージャ
 * （`server/self-origin.ts`）でも必要だが、そちらはその仕組みを先行ロード（eager load）
 * してはならない — `fast-path.test.ts` の import 境界ガードを参照。本モジュールは
 * `web-shell-static.ts` から再エクスポートされており、実行時アプリにとっての正式な
 * import 元は引き続き `web-shell-static.ts` である。
 *
 * 【補足】起動直後（ランタイム未準備の「コールド」状態）でも速く応答するために、
 * 重いモジュールを読み込まずに判定だけできるよう分離されている。
 */

/**
 * True when the request is a top-level document navigation (address-bar
 * load, link click, or refresh) rather than a programmatic fetch/XHR.
 *
 * Mirrors the `bypass` discriminator in `packages/web-shell/vite.config.ts`
 * so the daemon's SPA fallback claims exactly the requests the dev proxy
 * would have served `index.html` for — and leaves API fetches (which carry
 * `Accept: application/json`) to fall through to the JSON routes / 404.
 *
 * 日本語
 * リクエストがプログラムからの fetch/XHR ではなく、トップレベルの文書ナビゲーション
 * （アドレスバーからの読み込み、リンククリック、リロード）であれば true。
 *
 * `packages/web-shell/vite.config.ts` の `bypass` 判定と同じにしてあるので、デーモンの
 * SPA フォールバックは、開発用プロキシが `index.html` を返していたのとちょうど同じ
 * リクエストだけを引き受ける。API の fetch（`Accept: application/json` を付ける）は
 * JSON ルートや 404 にそのまま流れる。
 *
 * 【補足】判定に使うヘッダー: `Sec-Fetch-Mode: navigate` / `Sec-Fetch-Dest: document`
 * （ブラウザが自動付与する Fetch Metadata）、または `Accept` が text/html で始まるか
 * （いずれか 1 つで true。Accept は Sec-Fetch-* を送らないクライアント向けの代替【推測】）。
 */
export function isDocumentNavigation(req: Request): boolean {
  const fetchMode = req.headers['sec-fetch-mode'];
  const fetchDest = req.headers['sec-fetch-dest'];
  const accept = req.headers.accept ?? '';
  return (
    fetchMode === 'navigate' ||
    fetchDest === 'document' ||
    accept.trim().toLowerCase().startsWith('text/html')
  );
}

// 【補足】Web Shell の SPA（シングルページアプリ）内のページパス。これらへの文書ナビゲーションには
// index.html を返す（クライアント側ルーティングに任せる）。`as const` で要素を文字列リテラル型の
// 読み取り専用タプルにしている（Java の enum 定数の一覧に近い使い方）。
export const WEB_SHELL_PAGE_PATHS = [
  '/plugins',
  '/channels',
  '/channel-events',
  '/live',
  '/scheduled-tasks',
  '/pr-watches',
  '/goals',
  '/artifacts',
  '/settings',
] as const;

/**
 * Exact session deep-link document navigations: `/session/<id>` with an
 * optional trailing slash and no further segments. Expressed as a regex (not
 * an Express route) so callers outside the runtime app — the deferred-runtime
 * gate in `run-qwen-serve.ts` — can apply the same discriminator.
 *
 * 日本語
 * セッションのディープリンクへの文書ナビゲーションに完全一致する正規表現:
 * `/session/<id>`（末尾スラッシュは任意、それ以降のセグメントは不可）。Express のルートでなく
 * 正規表現で表すのは、実行時アプリの外にある呼び出し元（`run-qwen-serve.ts` の
 * 遅延ランタイムゲート）でも同じ判定を使えるようにするため。
 */
const SESSION_DEEP_LINK_PATH = /^\/session\/[^/]+\/?$/u;

/**
 * True when the request matches a route `mountWebShellAssets` registers
 * BEFORE `bearerAuth`. The deferred-runtime gate in `createDelegatingServeApp`
 * exempts exactly these so a cold daemon answers the shell's entry points the
 * same way the warm runtime app does, instead of 401ing browser navigations
 * that cannot attach the bearer header. Percent-encoded single-segment deep
 * links (e.g. `/session/<id>%2fstatus`) also match — Express does not decode
 * `%2F` during route matching — but they cannot reach an API route or session
 * data: pre-auth answers serve only the public shell HTML or the MCP App
 * sandbox proxy, identical to `GET /` (or the startup-failure envelope).
 * Keep in sync with the routes registered in `mountWebShellAssets` and
 * `mountMcpAppSandbox`, including the public manifest and service worker.
 *
 * 日本語
 * リクエストが、`mountWebShellAssets` が `bearerAuth` より前に登録するルートに一致すれば true。
 * `createDelegatingServeApp` の遅延ランタイムゲートはちょうどこれらを免除する。これにより
 * 起動直後（コールド）のデーモンも、準備済み（ウォーム）の実行時アプリと同じようにシェルの
 * 入口に応答でき、bearer ヘッダーを付けられないブラウザ遷移に 401 を返さずに済む。
 * パーセントエンコードされた単一セグメントのディープリンク（例: `/session/<id>%2fstatus`）も
 * 一致する — Express はルート照合時に `%2F` をデコードしないため — が、それで API ルートや
 * セッションデータに到達することはない。認証前の応答は公開シェル HTML か MCP App
 * サンドボックスプロキシだけで、`GET /`（または起動失敗時のエンベロープ）と同一である。
 * `mountWebShellAssets` と `mountMcpAppSandbox` で登録するルート（公開マニフェストと
 * サービスワーカーを含む）と同期させること。
 *
 * 【補足】判定順:
 * 1. GET/HEAD 以外は常に false（認証が必要）。
 * 2. `/`、`//`、`/assets`、`/assets/*`、`/mcp-app-sandbox`、PWA アセットは無条件で true。
 * 3. セッションのディープリンクと SPA ページパスは、文書ナビゲーションのときだけ true
 *    （API fetch は認証付きのルートに回す）。
 */
export function isPreAuthWebShellRequest(req: Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  // Express route matching is case-insensitive by default, so the warm app
  // serves /Session/<id> and /Assets/* pre-auth too; mirror that exactly.
  // Express のルート照合は既定で大文字小文字を区別しないため、ウォームなアプリは
  // /Session/<id> や /Assets/* も認証前に返す。その挙動をそのまま再現する。
  const reqPath = req.path.toLowerCase();
  if (
    reqPath === '/' ||
    // Express non-strict routing compiles `/` to `/^(?:\/)(?:\/$)?$/i`, so
    // a raw `//` also matches `app.get('/')` pre-auth (but `///` does not).
    // Express の非 strict ルーティングは `/` を `/^(?:\/)(?:\/$)?$/i` にコンパイルするので、
    // 生の `//` も認証前に `app.get('/')` に一致する（`///` は一致しない）。
    reqPath === '//' ||
    reqPath === '/assets' ||
    reqPath.startsWith('/assets/') ||
    reqPath === '/mcp-app-sandbox' ||
    // Manifest and worker requests cannot attach Authorization. Express
    // matches these routes case-insensitively with an optional trailing slash.
    // マニフェストとサービスワーカーのリクエストは Authorization を付けられない。Express は
    // これらのルートを大文字小文字を区別せず、末尾スラッシュ任意で照合する。
    WEB_SHELL_PWA_ASSETS.some(
      ({ route }) => reqPath === route || reqPath === `${route}/`,
    )
  )
    return true;
  return (
    (SESSION_DEEP_LINK_PATH.test(reqPath) ||
      WEB_SHELL_PAGE_PATHS.some(
        (route) => reqPath === route || reqPath === `${route}/`,
      )) &&
    isDocumentNavigation(req)
  );
}
