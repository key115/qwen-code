/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request } from 'express';
import { TLSSocket } from 'node:tls';
import { bearerAuth } from '../auth.js';
import { isPreAuthWebShellRequest } from '../web-shell-preauth.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { formatHostForAuthority, isLoopbackBind } from '../loopback-binds.js';
import { ACCESS_LOG_REJECT_LOCAL } from './access-log.js';
import type { ListenerScopedCredentials } from '../local-control/credentials.js';

// 【補足】このファイルの役割: daemon（qwen serve）の HTTP サーバーで、ブラウザが付ける
// `Origin` ヘッダーを「自分自身（同一オリジン）からのリクエスト」と判定できたときに取り除く
// Express ミドルウェアを 2 種類提供する。後段のブラウザオリジン検査（browser-origin wall:
// 他サイトからの CSRF 的なアクセスを Origin ヘッダーで拒否する仕組み）が、Web Shell（daemon が
// 配信するブラウザ UI）自身のリクエストまで拒否してしまわないようにするのが目的。
// 呼び出し元: packages/cli/src/serve/server.ts、run-qwen-serve.ts、managed-web-serve.ts。
// - installSelfOriginStripMiddleware: ループバック（127.0.0.1 / localhost 等）の同一オリジンを許可。
// - installRemoteSelfOriginMiddleware: 非ループバックで公開している場合に、同一オリジンかつ
//   Bearer トークン認証に通ったリクエストだけ Origin を外す。

// 【補足】installRemoteSelfOriginMiddleware の判定手順:
//   1. ループバック bind またはトークン未設定なら何もしない（ミドルウェア自体を登録しない）。
//   2. Origin / Host が無い、または primary リスナー以外からの接続なら素通し（Origin を残す＝後段で判定）。
//   3. 接続が TLS かどうかで scheme を決め、Host を正規化して `${scheme}://${authority}` と Origin を比較。
//   4. 一致し、かつ URL として正規形なら「同一オリジン候補」。
//   5. 事前認証不要の Web Shell 静的資産やペアリング交換は即許可、それ以外は bearerAuth で認証し、
//      成功したときだけ allow()（Origin を削除して next()）を呼ぶ。
// Host ヘッダーは信頼できる値として扱い、X-Forwarded-* などの転送ヘッダーは使わない。
export function installRemoteSelfOriginMiddleware(
  app: Application,
  bind: string,
  token: string | undefined | ListenerScopedCredentials,
): void {
  if (isLoopbackBind(bind) || !token) return;
  const authenticate = bearerAuth(token);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (!origin || !host || listenerIdentityOf(req).kind !== 'primary') {
      next();
      return;
    }
    const scheme =
      req.socket instanceof TLSSocket && req.socket.encrypted
        ? 'https'
        : 'http';
    // Browsers serialize Origin with a lowercase host and omit the
    // scheme-default port, while an intermediary may case-preserve Host or
    // keep an explicit default port. Normalize Host the same way before
    // comparing; never forwarded headers.
    // ブラウザは Origin のホストを小文字にし、スキーム既定のポートを省略して送る。一方、
    // 中継（プロキシ等）は Host の大文字小文字を保ったり、既定ポートを明示したまま残すことがある。
    // 比較の前に Host を同じ方法で正規化する。転送ヘッダー（forwarded headers）は決して使わない。
    let authority = host.toLowerCase();
    if (scheme === 'http' && authority.endsWith(':80'))
      authority = authority.slice(0, -3);
    else if (scheme === 'https' && authority.endsWith(':443'))
      authority = authority.slice(0, -4);
    if (origin !== `${scheme}://${authority}`) {
      next();
      return;
    }
    try {
      if (new URL(origin).origin !== origin) {
        next();
        return;
      }
    } catch {
      next();
      return;
    }
    // Charge a same-origin credential reject to the pre-auth budget, not
    // the operator one: the marker is set provisionally and cleared when
    // the bearer actually verifies.
    // 同一オリジンでの認証失敗は、オペレーター用ではなく事前認証（pre-auth）の予算に計上する:
    // マーカーを仮に立てておき、Bearer が実際に検証できたときに消す。
    // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。res.locals は Express が
    // リクエストごとに用意するオブジェクトで、access-log.ts がこのマーカーを見てログ分類を変える。
    (res.locals ??= {})[ACCESS_LOG_REJECT_LOCAL] = true;
    const allow = () => {
      delete res.locals[ACCESS_LOG_REJECT_LOCAL];
      delete req.headers.origin;
      next();
    };
    // Public shell assets cannot attach Authorization. Pairing exchange has
    // its own single-use credential check before the ordinary bearer gate.
    // 公開されている Shell の静的資産は Authorization ヘッダーを付けられない。ペアリング交換
    // （pairing exchange）は、通常の Bearer 検査の前に独自の使い捨て資格情報チェックを持つ。
    if (
      isPreAuthWebShellRequest(req) ||
      (req.method === 'POST' && req.path === '/web-shell/pairing/exchange')
    )
      allow();
    else authenticate(req, res, allow);
  });
}

/**
 * Allow same-origin requests from the Web Shell. Browsers send an `Origin`
 * header on same-origin POST/fetch calls; the browser-origin wall would reject
 * them. Only loopback origins are matched.
 *
 * 日本語
 * Web Shell からの同一オリジンリクエストを許可する。ブラウザは同一オリジンの POST/fetch でも
 * `Origin` ヘッダーを送るため、そのままではブラウザオリジン検査（browser-origin wall）に拒否されてしまう。
 * 一致対象はループバックのオリジンだけ。
 *
 * 【補足】ポートは listen 後に決まる（0 指定で OS 割り当ての場合もある）ため getPort() で遅延取得し、
 * ポートが変わったときだけ許可オリジン集合（cachedSelfOrigins）を作り直すキャッシュ構造になっている。
 * bind 先がループバックなら、そのホスト表記（IPv6 は [] 付き）も集合に加える。
 * Origin が集合に含まれれば req.headers.origin を削除し、後段のオリジン検査を通過させる。
 */
export function installSelfOriginStripMiddleware(
  app: Application,
  getPort: () => number,
  bind: string,
): void {
  let cachedStripPort = -1;
  let cachedSelfOrigins: Set<string> = new Set();
  const boundHost = isLoopbackBind(bind)
    ? formatHostForAuthority(bind)
    : undefined;

  app.use((req: Request, _res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const port = getPort();
      if (port !== cachedStripPort) {
        cachedStripPort = port;
        // Both schemes: under `--tls-cert/--tls-key` the loopback web
        // shell is served over https, so its same-origin requests carry
        // an `https://` Origin. Loopback hosts are trusted as same-origin
        // regardless of scheme.
        // 両方のスキームを含める: `--tls-cert/--tls-key` 指定時はループバックの Web Shell が
        // https で配信され、その同一オリジンリクエストは `https://` の Origin を持つ。
        // ループバックのホストはスキームに関係なく同一オリジンとして信頼する。
        // 【補足】host.docker.internal は Docker コンテナからホストを指す名前で、コンテナ内ブラウザ経由の利用を想定【推測】。
        cachedSelfOrigins = new Set([
          `http://127.0.0.1:${port}`,
          `http://localhost:${port}`,
          `http://[::1]:${port}`,
          `http://host.docker.internal:${port}`,
          `https://127.0.0.1:${port}`,
          `https://localhost:${port}`,
          `https://[::1]:${port}`,
          `https://host.docker.internal:${port}`,
        ]);
        if (boundHost) {
          cachedSelfOrigins.add(`http://${boundHost}:${port}`);
          cachedSelfOrigins.add(`https://${boundHost}:${port}`);
        }
        // RFC 7230 §5.4: browsers omit the port in the Origin header when
        // it matches the scheme default (http→80, https→443).
        // RFC 7230 §5.4: ポートがスキーム既定値（http→80, https→443）と同じとき、
        // ブラウザは Origin ヘッダーでポートを省略する。
        if (port === 80) {
          for (const host of [
            '127.0.0.1',
            'localhost',
            '[::1]',
            'host.docker.internal',
          ]) {
            cachedSelfOrigins.add(`http://${host}`);
          }
          if (boundHost) {
            cachedSelfOrigins.add(`http://${boundHost}`);
          }
        } else if (port === 443) {
          for (const host of [
            '127.0.0.1',
            'localhost',
            '[::1]',
            'host.docker.internal',
          ]) {
            cachedSelfOrigins.add(`https://${host}`);
          }
          if (boundHost) {
            cachedSelfOrigins.add(`https://${boundHost}`);
          }
        }
      }
      if (cachedSelfOrigins.has(origin)) {
        delete req.headers.origin;
      }
    }
    next();
  });
}
