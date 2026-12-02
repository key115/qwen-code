/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { formatHostForAuthority, isLoopbackBind } from './loopback-binds.js';
import {
  singleTokenCredentials,
  type ListenerScopedCredentials,
} from './local-control/credentials.js';
import { listenerIdentityOf } from './local-control/listener-identity.js';
import { ACCESS_LOG_REJECT_LOCAL } from './server/access-log.js';

// 【補足】このファイルの役割: `qwen serve`（HTTP デーモン）の入口で動く認証・CORS 関連の Express
// ミドルウェア群を提供する。
// - ブラウザ由来リクエストの拒否（denyBrowserOriginCors）と `--allow-origin` による CORS 許可リスト
//   （parseAllowOriginPatterns / allowOriginCors / MutableOriginAllowlist）
// - Host ヘッダー検証による DNS リバインディング対策（hostAllowlist）
// - Bearer トークン認証（bearerAuth）と、認証済み・運用者権限の判定（requestWasAuthenticated /
//   requestHasOperatorAuthority）、ルート単位の変更系ゲート（createMutationGate）
// 主な利用元: packages/cli/src/serve/server.ts（ミドルウェア組み立て）、run-qwen-serve.ts（起動時の
// 引数検証）、remote-access.ts、managed-web-serve.ts。
// 【補足】Express のミドルウェアは `(req, res, next) => void` 形式の関数で、`next()` を呼ぶと次の
// ミドルウェアへ進み、呼ばずに `res` へ応答を書けばそこで処理が打ち切られる（Java の Servlet Filter の
// chain.doFilter() に相当）。

/**
 * Stamp the access-log reject marker so the line is charged to the
 * pre-authentication budget, not the operator one. res.locals is an
 * Express convenience that embedded shims may not provide.
 *
 * 日本語
 * アクセスログの「拒否」マーカーを付け、そのログ行が運用者向けの枠ではなく認証前（pre-authentication）の
 * 枠として計上されるようにする。res.locals は Express の便利機能で、組み込み用のシム（shim）では
 * 用意されていない場合がある。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」論理代入演算子。
 */
function markPreAuthReject(res: Response): void {
  (res.locals ??= {})[ACCESS_LOG_REJECT_LOCAL] = true;
}

/**
 * Reject any request that carries an `Origin` header. CLI/SDK clients never
 * set Origin; only browsers do. Returning a deterministic 403 JSON keeps
 * the daemon from CSRF-ing itself (and is more useful to clients than the
 * 500 HTML default that the `cors` package's error-callback path produces
 * when no Express error middleware is registered). `Vary: Origin` keeps
 * intermediary caches from mixing browser and CLI/SDK responses.
 *
 * 日本語
 * `Origin` ヘッダーを持つリクエストをすべて拒否する。CLI/SDK クライアントは Origin を付けず、
 * 付けるのはブラウザだけ。決定的な 403 JSON を返すことで、デーモンが自分自身に対する CSRF
 * （クロスサイトリクエストフォージェリ）を受けないようにする（Express のエラーミドルウェアが無いときに
 * `cors` パッケージのエラーコールバック経路が返す 500 HTML よりもクライアントにとって有用）。
 * `Vary: Origin` は、中間キャッシュがブラウザ向けと CLI/SDK 向けの応答を混同しないようにする。
 *
 * 【補足】`--allow-origin` が指定されていない場合のデフォルトの CORS ミドルウェア。指定時は allowOriginCors が代わりに使われる。
 */
export const denyBrowserOriginCors: RequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (req.headers.origin) {
    res.setHeader('Vary', 'Origin');
    markPreAuthReject(res);
    res.status(403).json({ error: 'Request denied by CORS policy' });
    return;
  }
  next();
};

/**
 * A loopback host admitted on any port, written `<scheme>://<host>:*`.
 *
 * The desktop client loads its own Web Shell from
 * `http://127.0.0.1:<OS-assigned>` and the port changes on every launch, so
 * no fixed-port origin can match it. The wildcard is deliberately limited to
 * a loopback host: the host still has to match exactly, and the `*` literal
 * keeps its own meaning (any origin, REST only).
 *
 * 日本語
 * 任意のポートで許可するループバックホスト。`<scheme>://<host>:*` と書く。
 *
 * デスクトップクライアントは自前の Web Shell を `http://127.0.0.1:<OS が割り当てたポート>` から読み込み、
 * ポートは起動のたびに変わるため、固定ポートのオリジンでは一致させられない。ワイルドカードは意図的に
 * ループバックホストに限定している: ホストは厳密一致が必要で、`*` リテラル単体は従来の意味
 * （任意のオリジン、REST のみ）のまま。
 */
export interface LoopbackPortWildcard {
  protocol: string;
  hostname: string;
}

/**
 * Parsed shape of `--allow-origin <pattern>...`. The
 * literal `*` collapses into a single boolean flag; explicit origin
 * strings live in a Set keyed by the lowercased origin (RFC 6454 §4
 * scheme/host case-insensitivity, port-sensitive). Loopback hosts may
 * instead opt into any port through `loopbackPortWildcards`.
 *
 * 日本語
 * `--allow-origin <pattern>...` を解析した結果の形。リテラル `*` は 1 つの真偽値フラグにまとめられ、
 * 明示的なオリジン文字列は小文字化したオリジンをキーとする Set に入る（RFC 6454 §4 によりスキーム・
 * ホストは大文字小文字を区別せず、ポートは区別する）。ループバックホストは代わりに
 * `loopbackPortWildcards` で任意ポートを許可できる。
 */
export interface ParsedAllowOriginPatterns {
  allowAny: boolean;
  origins: Set<string>;
  loopbackPortWildcards?: LoopbackPortWildcard[];
}

/**
 * Thrown by `parseAllowOriginPatterns` when an entry
 * is neither the `*` literal nor a value that round-trips through
 * `new URL(...).origin`. Caught at boot in `runQwenServe` and converted
 * to a structured stderr message identifying the malformed entry.
 *
 * Rejection is strict by intent: trailing slashes, paths, userinfo, and
 * query strings all fail the equality check. Auto-normalizing would
 * silently accept ambiguous input — operators are better served by an
 * explicit "fix your config" than a silent accept-and-rewrite.
 *
 * 日本語
 * エントリが `*` リテラルでも、`new URL(...).origin` で往復して同じ値になるものでもない場合に
 * `parseAllowOriginPatterns` が投げる例外。起動時に `runQwenServe` で捕捉され、不正なエントリを
 * 示す構造化された stderr メッセージに変換される。
 *
 * 拒否は意図的に厳格: 末尾スラッシュ、パス、ユーザー情報、クエリ文字列はすべて一致チェックで失敗する。
 * 自動正規化すると曖昧な入力を黙って受け入れてしまう — 運用者にとっては、黙って受け入れて書き換えるより
 * 「設定を直せ」と明示されるほうが良い。
 */
export class InvalidAllowOriginPatternError extends Error {
  readonly pattern: string;
  constructor(pattern: string, reason: string) {
    super(
      `Invalid --allow-origin pattern ${JSON.stringify(pattern)}: ${reason}. ` +
        'Expected `*`, a URL origin of the form ' +
        '`<scheme>://<host>[:<port>]`, or a loopback port wildcard ' +
        '`<scheme>://<loopback-host>:*` (no trailing slash, no path, no ' +
        'userinfo, no query).',
    );
    this.name = 'InvalidAllowOriginPatternError';
    this.pattern = pattern;
  }
}

/**
 * Validate the raw `--allow-origin` arg list and fold
 * it into the lookup-friendly `ParsedAllowOriginPatterns` shape. Throws
 * `InvalidAllowOriginPatternError` on the first malformed entry so the
 * operator sees the exact value to fix.
 *
 * Entries are matched origin-style (scheme + host + port). Scheme/host
 * lowercase per RFC 6454 §4; port stays exact (origins don't carry a
 * path, so there's nothing to canonicalize past `.origin`).
 *
 * 日本語
 * 生の `--allow-origin` 引数リストを検証し、検索しやすい `ParsedAllowOriginPatterns` 形式に畳み込む。
 * 最初の不正なエントリで `InvalidAllowOriginPatternError` を投げ、運用者が直すべき値を正確に示す。
 *
 * エントリはオリジン形式（スキーム + ホスト + ポート）で照合される。スキーム・ホストは RFC 6454 §4 に
 * 従い小文字化し、ポートはそのまま厳密一致（オリジンはパスを持たないので `.origin` 以上に正規化するものは無い）。
 *
 * 【補足】処理の分岐:
 * 1. `*` → allowAny = true
 * 2. `:*` で終わる → ループバックホストのポートワイルドカード（http/https のみ、ポート指定不可、正規形必須）
 * 3. それ以外 → 通常のオリジン。正規形と完全一致しなければ拒否し、小文字化して Set に追加
 */
export function parseAllowOriginPatterns(
  raw: readonly string[],
): ParsedAllowOriginPatterns {
  const origins = new Set<string>();
  const loopbackPortWildcards: LoopbackPortWildcard[] = [];
  let allowAny = false;
  for (const entry of raw) {
    if (entry === '*') {
      allowAny = true;
      continue;
    }
    if (entry.endsWith(':*')) {
      const base = entry.slice(0, -2);
      let parsed: URL;
      try {
        parsed = new URL(base);
      } catch {
        throw new InvalidAllowOriginPatternError(entry, 'not a parseable URL');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new InvalidAllowOriginPatternError(
          entry,
          'port wildcards are only supported for http and https origins',
        );
      }
      if (parsed.origin !== base) {
        throw new InvalidAllowOriginPatternError(
          entry,
          `expected the canonical origin ${JSON.stringify(parsed.origin)} ` +
            'without trailing slash, path, userinfo, or query',
        );
      }
      if (parsed.port !== '') {
        throw new InvalidAllowOriginPatternError(
          entry,
          'a port wildcard replaces the port; do not name one before `:*`',
        );
      }
      if (!isLoopbackBind(parsed.hostname)) {
        throw new InvalidAllowOriginPatternError(
          entry,
          'port wildcards are only supported for loopback hosts',
        );
      }
      loopbackPortWildcards.push({
        protocol: parsed.protocol,
        hostname: parsed.hostname.toLowerCase(),
      });
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new InvalidAllowOriginPatternError(entry, 'not a parseable URL');
    }
    // Browser-extension schemes (`chrome-extension:`, `moz-extension:`) get an
    // opaque `null` origin from the URL spec, so they can't round-trip through
    // `.origin`. Rebuild their canonical origin from scheme+host; the equality
    // check below still rejects a trailing slash / path / userinfo / query
    // because each of those makes `entry` differ from `<scheme>//<host>`.
    // ブラウザ拡張のスキーム（`chrome-extension:`、`moz-extension:`）は URL 仕様上 不透明な `null` オリジンに
    // なるため、`.origin` で往復できない。そこでスキーム + ホストから正規のオリジンを組み立て直す。
    // 末尾スラッシュ・パス・ユーザー情報・クエリはいずれも `entry` を `<scheme>//<host>` と異ならせるので、
    // 下の一致チェックで引き続き拒否される。
    const canonical =
      parsed.origin === 'null'
        ? `${parsed.protocol}//${parsed.host}`
        : parsed.origin;
    if (canonical !== entry) {
      throw new InvalidAllowOriginPatternError(
        entry,
        `expected the canonical origin ${JSON.stringify(canonical)} ` +
          'without trailing slash, path, userinfo, or query',
      );
    }
    origins.add(canonical.toLowerCase());
  }
  return { allowAny, origins, loopbackPortWildcards };
}

// 【補足】許可リスト中の、ループバック以外を指す http/https オリジンを 1 つ返す（無ければ undefined）。
// run-qwen-serve.ts の起動処理と server.ts（createServeApp）で使われ、そのようなオリジンがあるのにトークン未設定なら起動を拒否する
// （外部のブラウザオリジンから運用者 API ＝コード実行まで操作されうるため）。
export function findNonLoopbackHttpOrigin(
  patterns: ParsedAllowOriginPatterns,
): string | undefined {
  for (const origin of patterns.origins) {
    const parsed = new URL(origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !isLoopbackBind(parsed.hostname)
    ) {
      return origin;
    }
  }
  return undefined;
}

/**
 * The read side of the CORS allowlist, so the middleware can be built once at
 * app construction over a set that changes later.
 *
 * 日本語
 * CORS 許可リストの読み取り側インターフェース。後から内容が変わる集合に対して、ミドルウェアを
 * アプリ構築時に 1 回だけ組み立てられるようにする。
 */
export interface OriginMatcher {
  allows(origin: string): boolean;
}

function matchesLoopbackPortWildcard(
  origin: string,
  wildcards: readonly LoopbackPortWildcard[] | undefined,
): boolean {
  if (!wildcards || wildcards.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  // An Origin header carries no path. Accept the canonical serialization,
  // which drops a scheme-default port (`http://127.0.0.1:80` becomes
  // `http://127.0.0.1`), so a non-browser client that spells that port still
  // matches the "any port" contract.
  // Origin ヘッダーはパスを持たない。スキームのデフォルトポートを省いた正規のシリアライズ形式
  // （`http://127.0.0.1:80` は `http://127.0.0.1` になる）を受け入れ、さらにそのポートを明示した
  // ブラウザ以外のクライアントも「任意のポート」という約束どおり一致させる。
  if (parsed.origin !== origin) {
    const defaultPort = parsed.protocol === 'http:' ? '80' : '443';
    if (origin !== `${parsed.origin}:${defaultPort}`) return false;
  }
  return wildcards.some(
    (wildcard) =>
      wildcard.protocol === parsed.protocol &&
      wildcard.hostname === parsed.hostname,
  );
}

/**
 * Match an origin against the explicitly listed entries: static origins and
 * loopback port wildcards. `*` is intentionally excluded so callers such as
 * the WebSocket CSRF gate can keep a tighter policy than REST CORS.
 *
 * 日本語
 * 明示的に列挙されたエントリ（静的オリジンとループバックのポートワイルドカード）とオリジンを照合する。
 * `*` は意図的に除外しており、WebSocket の CSRF ゲートなどの呼び出し側が REST の CORS より厳しい
 * ポリシーを維持できるようにしている。
 */
export function originIsExplicitlyAllowed(
  patterns: ParsedAllowOriginPatterns,
  origin: string,
): boolean {
  const normalized = origin.toLowerCase();
  if (patterns.origins.has(normalized)) return true;
  return matchesLoopbackPortWildcard(
    normalized,
    patterns.loopbackPortWildcards,
  );
}

/** Match an origin the way the REST CORS middleware does, including `*`. （REST の CORS ミドルウェアと同じ方法で、`*` も含めてオリジンを照合する） */
export function allowOriginMatches(
  patterns: ParsedAllowOriginPatterns,
  origin: string,
): boolean {
  return patterns.allowAny || originIsExplicitlyAllowed(patterns, origin);
}

/**
 * A CORS allowlist that accepts runtime additions.
 *
 * `--allow-origin` entries are fixed at boot, but a Local Control session
 * advertises a LAN origin that does not exist until it is enabled and must
 * stop being honored the moment it is disabled. Registering a second CORS
 * middleware at that point would not work — Express middleware order is fixed
 * once the app is built — so the middleware is installed once over this
 * object and the set behind it moves instead.
 *
 * Dynamic entries are keyed so a caller revokes exactly what it added,
 * without needing to know whether the same origin was also configured
 * statically (in which case removing it must not revoke the operator's entry).
 *
 * 日本語
 * 実行時の追加を受け付ける CORS 許可リスト。
 *
 * `--allow-origin` のエントリは起動時に固定されるが、Local Control セッションが広告する LAN オリジンは
 * 有効化されるまで存在せず、無効化された瞬間に許可をやめなければならない。その時点で 2 つ目の CORS
 * ミドルウェアを登録しても機能しない — Express のミドルウェア順序はアプリ構築後は固定 — ため、
 * ミドルウェアはこのオブジェクトの上に 1 回だけ組み込み、その背後の集合のほうを変化させる。
 *
 * 動的エントリはキー付きで管理されるため、呼び出し側は自分が追加したものだけを正確に取り消せる。
 * 同じオリジンが静的にも設定されていたかを知る必要はない（その場合、削除しても運用者のエントリは取り消されない）。
 *
 * 【補足】`#allowAny` などの `#` 付きフィールドは ECMAScript のプライベートフィールドで、TypeScript の
 * `private` と違い実行時にもクラス外からアクセスできない（Java の private に近い強さ）。
 * 利用元: packages/cli/src/serve/remote-access.ts、server.ts。
 */
export class MutableOriginAllowlist implements OriginMatcher {
  readonly #allowAny: boolean;
  readonly #static: ReadonlySet<string>;
  readonly #wildcards: readonly LoopbackPortWildcard[];
  readonly #dynamic = new Map<string, string>();

  constructor(base: ParsedAllowOriginPatterns) {
    this.#allowAny = base.allowAny;
    this.#static = new Set(base.origins);
    this.#wildcards = base.loopbackPortWildcards ?? [];
  }

  allows(origin: string): boolean {
    if (this.#allowAny) return true;
    const normalized = origin.toLowerCase();
    if (this.#static.has(normalized)) return true;
    if (matchesLoopbackPortWildcard(normalized, this.#wildcards)) return true;
    for (const value of this.#dynamic.values()) {
      if (value === normalized) return true;
    }
    return false;
  }

  /** Add a runtime origin under `key`; re-adding the same key replaces it. （実行時オリジンを `key` で追加する。同じキーで再追加すると置き換わる） */
  add(key: string, origin: string): void {
    this.#dynamic.set(key, origin.toLowerCase());
  }

  remove(key: string): void {
    this.#dynamic.delete(key);
  }
}

// 【補足】`'allows' in patterns` はプロパティ存在チェックによる型の絞り込み（narrowing）。
// OriginMatcher ならそのまま返し、ParsedAllowOriginPatterns なら allowOriginMatches を包んだ matcher を作る。
function toMatcher(
  patterns: ParsedAllowOriginPatterns | OriginMatcher,
): OriginMatcher {
  return 'allows' in patterns
    ? patterns
    : {
        allows: (origin: string) => allowOriginMatches(patterns, origin),
      };
}

/**
 * Build the CORS allowlist middleware. Replaces
 * `denyBrowserOriginCors` when `--allow-origin` is configured — owns both
 * halves of the policy (match → allow with CORS headers, unmatched →
 * 403). When no `Origin` header is present (CLI/SDK clients), passes
 * through with no work.
 *
 * Mirrors the `denyBrowserOriginCors` 403 body verbatim so existing
 * clients that parsed the wall's response don't have to special-case the
 * allowlist deployment shape.
 *
 * OPTIONS preflight short-circuits with 204 when the browser includes a
 * preflight request header. Plain OPTIONS requests keep flowing downstream
 * with CORS headers attached.
 *
 * `Access-Control-Allow-Credentials` is intentionally NOT set: the
 * daemon's auth model is bearer-token-in-`Authorization`, which works
 * cross-origin without `credentials: 'include'`. Adding credentials
 * would require a separate flag plus a "no `*` allowed" boot check
 * (CORS spec forbids `*` with credentials).
 *
 * 日本語
 * CORS 許可リストのミドルウェアを組み立てる。`--allow-origin` が設定されている場合は
 * `denyBrowserOriginCors` の代わりに使われ、ポリシーの両面（一致 → CORS ヘッダー付きで許可、
 * 不一致 → 403）を担う。`Origin` ヘッダーが無い場合（CLI/SDK クライアント）は何もせず通過させる。
 *
 * 403 の本文は `denyBrowserOriginCors` と一字一句同じにしているので、拒否応答を解析していた既存クライアントが
 * 許可リスト構成を特別扱いする必要はない。
 *
 * OPTIONS のプリフライト（preflight）は、ブラウザがプリフライト用のリクエストヘッダーを含めた場合に 204 で
 * 即座に返す。そうでない通常の OPTIONS リクエストは CORS ヘッダーを付けて後続へ流す。
 *
 * `Access-Control-Allow-Credentials` は意図的に設定しない: デーモンの認証方式は `Authorization` ヘッダーの
 * Bearer トークンで、`credentials: 'include'` 無しでもクロスオリジンで機能する。credentials を追加するには
 * 別フラグと「`*` 禁止」の起動時チェックが必要になる（CORS 仕様は credentials と `*` の併用を禁じている）。
 *
 * 【補足】リスナーが remote-access（リモートアクセス用リスナー）の場合は、そのリスナー固有の許可リストで照合し、
 * ACP 用のヘッダー（Acp-Connection-Id など）も許可・公開する。
 */
export function allowOriginCors(
  patterns: ParsedAllowOriginPatterns | OriginMatcher,
): RequestHandler {
  const matcher = toMatcher(patterns);
  const allowedMethods = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
  // `X-Qwen-Event-Epoch` pairs with `Last-Event-ID` on SSE reconnects
  // (DAEMON-001): it must survive preflight AND be readable from the
  // response, or cross-origin clients silently lose stale-cursor detection.
  // `X-Qwen-Event-Epoch` は SSE 再接続時に `Last-Event-ID` と対で使われる（DAEMON-001）: プリフライトを
  // 通過し、かつ応答から読み取れなければならない。そうでないとクロスオリジンのクライアントは古いカーソルの
  // 検出を黙って失う。
  const allowedHeaders =
    'Authorization, Content-Type, X-Qwen-Client-Id, Last-Event-ID, X-Qwen-Event-Epoch, If-None-Match';
  const maxAgeSeconds = '86400';
  const exposedHeaders =
    'Retry-After, X-Qwen-Event-Epoch, X-Qwen-SSE-Stream-Id';
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (!origin) {
      next();
      return;
    }
    // `Origin: null` is sent by sandboxed iframes, file:// documents,
    // data: URLs, and cross-origin redirects. Echoing it under `*`
    // would let any attacker page mint a sandboxed iframe to read API
    // responses without holding the bearer locally. The CORS spec
    // doesn't forbid `null` echoes but the threat surface is non-
    // obvious. Operators who genuinely need null origins (a rare set
    // — typically only debugging file:// HTML) can ask for an opt-in
    // flag if/when that materializes.
    // `Origin: null` はサンドボックス化された iframe、file:// の文書、data: URL、クロスオリジンの
    // リダイレクトから送られる。`*` の下でこれをそのまま返すと、攻撃者のページがサンドボックス iframe を
    // 作るだけで、ローカルに Bearer トークンを持たずに API 応答を読めてしまう。CORS 仕様は `null` の
    // 返送を禁じていないが、脅威の範囲が分かりにくい。本当に null オリジンが必要な運用者（主に file:// の
    // HTML をデバッグする場合などごく少数）は、必要になったらオプトインのフラグを要望すればよい。
    if (origin === 'null') {
      res.setHeader('Vary', 'Origin');
      markPreAuthReject(res);
      res.status(403).json({ error: 'Request denied by CORS policy' });
      return;
    }
    const listener = listenerIdentityOf(req);
    const matched =
      listener.kind === 'remote-access'
        ? listener.allowedOrigins?.allows(origin) === true
        : matcher.allows(origin);
    if (matched) {
      // Echo the request's origin verbatim (not literal `*`) even under
      // the any-origin pattern. Browser caches use the echo paired with
      // `Vary: Origin` as the response key, and echoing leaves room to
      // add `Access-Control-Allow-Credentials` in a future flag without
      // a schema change (the CORS spec forbids `*` with credentials).
      // 任意オリジン許可のパターンでも、リテラル `*` ではなくリクエストのオリジンをそのまま返す。
      // ブラウザのキャッシュは返されたオリジンと `Vary: Origin` の組を応答のキーにする。また返送方式なら、
      // 将来フラグで `Access-Control-Allow-Credentials` を追加する余地がスキーマ変更なしで残る
      // （CORS 仕様は credentials と `*` の併用を禁じている）。
      // 【補足】remote-access リスナーではメソッドに `, PUT` を追加しているが、allowedMethods に既に PUT が
      // 含まれているため結果的に重複する（動作上の害はない）。
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Methods',
        listener.kind === 'remote-access'
          ? `${allowedMethods}, PUT`
          : allowedMethods,
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        listener.kind === 'remote-access'
          ? `${allowedHeaders}, Acp-Connection-Id, Acp-Session-Id`
          : allowedHeaders,
      );
      res.setHeader('Access-Control-Max-Age', maxAgeSeconds);
      res.setHeader(
        'Access-Control-Expose-Headers',
        listener.kind === 'remote-access'
          ? `${exposedHeaders}, Acp-Connection-Id`
          : exposedHeaders,
      );
      if (
        req.method === 'OPTIONS' &&
        (req.headers['access-control-request-method'] ||
          req.headers['access-control-request-headers'])
      ) {
        res.status(204).end();
        return;
      }
      next();
      return;
    }
    // `Vary: Origin` on the reject path too — the daemon now returns
    // different status codes for the same URL depending on Origin, and
    // an intermediary cache (corporate proxy, CDN) without origin
    // awareness could otherwise serve a stale 403 to a different
    // origin. The match path sets the same header for symmetry.
    // 拒否経路でも `Vary: Origin` を付ける — デーモンは同じ URL に対し Origin によって異なるステータスコードを
    // 返すようになったため、オリジンを意識しない中間キャッシュ（社内プロキシ、CDN）が別オリジンに古い 403 を
    // 返してしまうおそれがある。一致経路でも対称性のために同じヘッダーを付けている。
    res.setHeader('Vary', 'Origin');
    markPreAuthReject(res);
    res.status(403).json({ error: 'Request denied by CORS policy' });
  };
}

/**
 * Reject requests whose Host header isn't one of the bound interfaces.
 * Defense against DNS rebinding when the daemon is on loopback.
 *
 * `bind` is the hostname the listener was started with. `getPort` is read
 * lazily on each request because callers commonly request port 0 (ephemeral)
 * and only learn the actual port once `listen()` has resolved.
 *
 * 日本語
 * Host ヘッダーがバインドしたインターフェースのいずれでもないリクエストを拒否する。
 * デーモンがループバック上にある場合の DNS リバインディング（DNS rebinding）攻撃への防御。
 *
 * `bind` はリスナー起動時に指定したホスト名。`getPort` はリクエストごとに遅延評価される。
 * 呼び出し側はポート 0（エフェメラル）を指定することが多く、実際のポートは `listen()` 完了後にしか分からないため。
 *
 * 【補足】DNS リバインディング: 攻撃者のドメイン名を後から 127.0.0.1 に解決させ、ブラウザに
 * 「同一オリジン」としてローカルデーモンへアクセスさせる攻撃。Host ヘッダーは攻撃者のドメイン名のままに
 * なるので、許可されたホスト名と照合すれば防げる。
 * リスナーが primary（通常の待ち受け）なら buildPrimaryHostGate、それ以外（LAN 用 Local Control 等）なら
 * リスナー固有の authority と照合する。
 */
export function hostAllowlist(
  bind: string,
  getPort: () => number,
): RequestHandler {
  const primaryGate = buildPrimaryHostGate(bind, getPort);
  return (req: Request, res: Response, next: NextFunction) => {
    const listener = listenerIdentityOf(req);
    if (listener.kind === 'primary') {
      primaryGate(req, res, next);
      return;
    }
    // The LAN listener always carries a real Host gate, whatever the primary
    // bind is. This is the DNS-rebinding defense the CLI path lacked: it bound
    // the daemon itself to `0.0.0.0`, which took the non-loopback opt-out
    // below and left the LAN with no Host check at all, while the Rust proxy
    // enforced one per request.
    //
    // Accept the exact bind authority plus the canonical authority browsers
    // send when the scheme uses its default port.
    //
    // 日本語
    // LAN リスナーは primary のバインド先にかかわらず、常に本物の Host ゲートを持つ。これは CLI 経路に
    // 欠けていた DNS リバインディング対策である: CLI 経路ではデーモン自体を `0.0.0.0` にバインドしていたため、
    // 下記の非ループバック用の素通し（opt-out）に入り、LAN 側には Host チェックが一切無かった
    // （一方 Rust プロキシはリクエストごとに検査していた）。
    //
    // バインドした authority そのものと、スキームがデフォルトポートを使う場合にブラウザが送る正規の
    // authority の両方を受け入れる。
    const host = (req.headers.host || '').toLowerCase();
    const browserHost =
      listener.origin === undefined
        ? undefined
        : new URL(listener.origin).host.toLowerCase();
    if (
      listener.authority === undefined ||
      (host !== listener.authority && host !== browserHost)
    ) {
      markPreAuthReject(res);
      res.status(403).json({ error: 'Invalid Host header' });
      return;
    }
    next();
  };
}

function buildPrimaryHostGate(
  bind: string,
  getPort: () => number,
): RequestHandler {
  if (!isLoopbackBind(bind)) {
    // For non-loopback binds the operator chose the surface area; trust the
    // bearer token gate to cover Host header spoofing.
    // 非ループバックのバインドでは、公開範囲は運用者が選んだもの。Host ヘッダーの偽装対策は
    // Bearer トークンのゲートに任せる。
    return (_req: Request, _res: Response, next: NextFunction) => next();
  }
  // Cache the allowed-Host Set per port. `getPort()` is invoked
  // lazily because tests bind to ephemeral port 0 — the actual port
  // is only known after `listen()` resolves and tests can call
  // through with a placeholder port that flips later. SSE
  // heartbeats and high-frequency probes go through this middleware,
  // so allocating a fresh Set + 4 interpolated strings per request
  // is wasted work. Rebuild only when the port changes.
  // 許可する Host の Set をポートごとにキャッシュする。テストはエフェメラルポート 0 にバインドするため
  // `getPort()` は遅延評価される — 実際のポートは `listen()` 完了後に分かり、テストは後で変わる仮のポートの
  // まま通過することもある。SSE のハートビートや高頻度のプローブもこのミドルウェアを通るので、
  // リクエストごとに新しい Set と 4 つの補間文字列を作るのは無駄。ポートが変わったときだけ作り直す。
  let cachedPort = -1;
  let cachedAllowed: Set<string> = new Set();
  const boundHost = formatHostForAuthority(bind);
  const allowedFor = (port: number): Set<string> => {
    if (port === cachedPort) return cachedAllowed;
    cachedPort = port;
    cachedAllowed = new Set([
      `localhost:${port}`,
      `127.0.0.1:${port}`,
      `[::1]:${port}`,
      `host.docker.internal:${port}`,
      `${boundHost}:${port}`,
    ]);
    // RFC 7230 §5.4: clients may omit the port suffix when it matches
    // the URI scheme's default. http → 80, https → 443. Accept the
    // no-port forms when we're listening on either default port
    // (uncommon but valid for an operator who points at a privileged
    // port for clean URLs, or who enables TLS on 443).
    // RFC 7230 §5.4: ポートが URI スキームのデフォルトと同じなら、クライアントはポート部分を省略してよい
    // （http → 80、https → 443）。いずれかのデフォルトポートで待ち受けている場合はポート無しの形も受け入れる
    // （きれいな URL のために特権ポートを使う運用者や、443 で TLS を有効にする運用者向け。珍しいが正当）。
    if (port === 80 || port === 443) {
      cachedAllowed.add('localhost');
      cachedAllowed.add('127.0.0.1');
      cachedAllowed.add('[::1]');
      cachedAllowed.add('host.docker.internal');
      cachedAllowed.add(boundHost);
    }
    return cachedAllowed;
  };
  return (req: Request, res: Response, next: NextFunction) => {
    const port = getPort();
    // Per RFC 7230 §5.4, Host is case-insensitive. Express normalizes
    // header *names* to lowercase but NOT values, so a Docker-proxy
    // that capitalizes the hostname (`Host: Localhost:4170`) or a
    // platform with case-preserving DNS (`HOST.docker.internal`) would
    // get 403 with an exact-string compare. Lowercase both sides.
    // RFC 7230 §5.4 により Host は大文字小文字を区別しない。Express はヘッダーの「名前」は小文字化するが
    // 「値」はしないため、ホスト名を大文字化する Docker プロキシ（`Host: Localhost:4170`）や、大文字小文字を
    // 保持する DNS のプラットフォーム（`HOST.docker.internal`）では、文字列の完全一致比較だと 403 になる。
    // 両辺を小文字化する。
    const host = (req.headers.host || '').toLowerCase();
    if (!allowedFor(port).has(host)) {
      markPreAuthReject(res);
      res.status(403).json({ error: 'Invalid Host header' });
      return;
    }
    next();
  };
}

/**
 * Bearer token middleware. Primary loopback requests may be open when the
 * configured source has no token; Local Control always requires its pairing
 * credential. `runQwenServe` still enforces that any non-loopback primary bind
 * has a token, and that `--require-auth` boots only with a token configured.
 *
 * 日本語
 * Bearer トークンのミドルウェア。primary のループバックへのリクエストは、設定されたソースにトークンが
 * 無ければ開放（認証なし）になりうる。Local Control は常にペアリング用の認証情報を要求する。
 * 非ループバックの primary バインドには必ずトークンがあること、`--require-auth` はトークン設定時のみ
 * 起動できることは、引き続き `runQwenServe` が強制する。
 *
 * 【補足】`source` は単一トークン文字列（または未設定 undefined）か、リスナーごとに認証情報を持つ
 * ListenerScopedCredentials のどちらか。前者は singleTokenCredentials() で後者の形に揃える。
 * 検証に成功したリクエストには AUTHENTICATED_REQUEST シンボルの印を付け、後段の
 * requestWasAuthenticated() で参照できるようにする。
 */
export function bearerAuth(
  source: string | undefined | ListenerScopedCredentials,
): RequestHandler {
  const credentials =
    typeof source === 'object' && source !== null
      ? source
      : singleTokenCredentials(source);
  return (req: Request, res: Response, next: NextFunction) => {
    // Resolved per request rather than once at construction: the same app is
    // served by both the primary listener and, while Local Control is on, the
    // LAN listener — and they accept different credentials. See
    // `local-control/credentials.ts` for the scoping table.
    // 構築時に 1 回ではなくリクエストごとに解決する: 同じアプリが primary リスナーと、Local Control が
    // 有効な間は LAN リスナーの両方から提供され、それぞれ受け付ける認証情報が異なるため。
    // スコープの対応表は `local-control/credentials.ts` を参照。
    const listener = listenerIdentityOf(req);
    if (credentials.isOpen(listener)) {
      next();
      return;
    }
    const header = req.headers.authorization;
    if (!header) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    // Per RFC 7235 §2.1 / RFC 7230 §3.2.6 the auth scheme token is
    // case-insensitive — `Bearer` / `bearer` / `BEARER` are all valid.
    // Lowercase the scheme before comparing; the token value itself
    // stays case-sensitive (it's user-defined opaque material).
    //
    // Hand-rolled split rather than a regex like `^(\S+)\s+(.+)$`
    // because CodeQL flags the latter as a polynomial-regex risk on
    // user-controlled input (the `\s+` / `.+` overlap can backtrack
    // on adversarial whitespace-heavy headers). Two indexOf calls
    // are O(n) total with no backtracking.
    //
    // 日本語
    // RFC 7235 §2.1 / RFC 7230 §3.2.6 により認証スキームのトークンは大文字小文字を区別しない —
    // `Bearer` / `bearer` / `BEARER` はいずれも有効。比較前にスキームを小文字化する。トークンの値自体は
    // 大文字小文字を区別したまま（ユーザー定義の不透明な値なので）。
    //
    // `^(\S+)\s+(.+)$` のような正規表現ではなく手書きで分割している。CodeQL が、ユーザー入力に対する
    // 後者を多項式時間の正規表現リスク（ReDoS）として検出するため（`\s+` と `.+` の重なりが、空白だらけの
    // 悪意あるヘッダーでバックトラックしうる）。indexOf 2 回なら合計 O(n) でバックトラックも無い。
    const schemeEnd = header.indexOf(' ');
    if (schemeEnd <= 0) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const scheme = header.slice(0, schemeEnd).toLowerCase();
    if (scheme !== 'bearer') {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    // After the initial SP separator (the scheme→credentials boundary
    // matches RFC 9110 §11.6.2's `1*SP`), skip any extra BWS before
    // the credentials. RFC 7230 §3.2.6 BWS allows both SP (0x20)
    // and HTAB (0x09); accept both so a client emitting
    // `Authorization: Bearer \t<token>` (SP then HTAB) doesn't 401.
    // Pure-HTAB-as-separator (`Bearer\t<token>`) is still rejected
    // because the scheme parse uses `indexOf(' ')` — that's
    // intentional per RFC 9110, not an oversight.
    // 最初の SP 区切り（スキーム→認証情報の境界は RFC 9110 §11.6.2 の `1*SP` に一致）の後、認証情報の前に
    // ある余分な BWS（不正でない空白）を読み飛ばす。RFC 7230 §3.2.6 の BWS は SP（0x20）と HTAB（0x09）の
    // 両方を許すので、`Authorization: Bearer \t<token>`（SP の後に HTAB）を送るクライアントが 401 に
    // ならないよう両方受け入れる。HTAB のみを区切りにした形（`Bearer\t<token>`）はスキームの解析が
    // `indexOf(' ')` なので引き続き拒否される — これは RFC 9110 に沿った意図的な挙動で、見落としではない。
    let credStart = schemeEnd + 1;
    while (
      credStart < header.length &&
      (header.charCodeAt(credStart) === 0x20 ||
        header.charCodeAt(credStart) === 0x09)
    ) {
      credStart++;
    }
    const presented = header.slice(credStart);
    if (presented.length === 0) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!credentials.verify(presented, listener)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
      AUTHENTICATED_REQUEST
    ] = true;
    next();
  };
}

// 【補足】Symbol は一意なキーを作るプリミティブ。Request オブジェクトに文字列キーで印を付けると
// 他のミドルウェアやクライアント入力と衝突しうるが、Symbol キーなら外部から偽装できない。
export const AUTHENTICATED_REQUEST = Symbol('qwen.serve.authenticatedRequest');

/**
 * Whether the request presented credentials that `bearerAuth` verified.
 * NOTE: "open" loopback requests on a no-token daemon pass `bearerAuth`
 * without being authenticated. Keep that distinction intact: deployment
 * authority is evaluated separately by `requestHasOperatorAuthority`.
 *
 * 日本語
 * リクエストが、`bearerAuth` によって検証された認証情報を提示したかどうか。
 * 注意: トークン無しのデーモンへの「開放」ループバックリクエストは、認証されないまま `bearerAuth` を通過する。
 * この区別は維持すること: デプロイ上の権限は `requestHasOperatorAuthority` で別途評価される。
 */
export function requestWasAuthenticated(req: Request): boolean {
  return (
    (req as Request & { [AUTHENTICATED_REQUEST]?: true })[
      AUTHENTICATED_REQUEST
    ] === true
  );
}

export interface TrustedLoopbackModeInput {
  loopbackBind: boolean;
  tokenConfigured: boolean;
  requireAuth: boolean;
}

/** Whether the primary listener trusts every caller that can reach loopback. （primary リスナーが、ループバックに到達できるすべての呼び出し元を信頼するか） */
// 【補足】ループバックにバインド、かつトークン未設定、かつ `--require-auth` なし、の 3 条件がそろったときだけ true。
export function isTrustedLoopbackMode(
  input: TrustedLoopbackModeInput,
): boolean {
  return input.loopbackBind && !input.tokenConfigured && !input.requireAuth;
}

/**
 * Whether a request may act with daemon operator authority.
 *
 * Credential authentication and deployment-boundary authorization remain
 * separate facts: trusted loopback requests are authorized without being
 * stamped as bearer-authenticated.
 *
 * 日本語
 * リクエストがデーモンの運用者権限（operator authority）で操作してよいかどうか。
 *
 * 認証情報による認証（authentication）とデプロイ境界による認可（authorization）は別々の事実として扱う:
 * 信頼済みループバックのリクエストは、Bearer 認証済みの印は付かないまま認可される。
 */
export function requestHasOperatorAuthority(
  req: Request,
  trustedLoopbackMode: boolean,
): boolean {
  return (
    requestWasAuthenticated(req) ||
    (trustedLoopbackMode && listenerIdentityOf(req).kind === 'primary')
  );
}

/**
 * Per-route mutation gate.
 *
 * A single mutation-gating helper so all state-changing routes share one
 * choke point. Routes opt into `strict: true` to enforce
 * operator authority without changing legacy non-strict behavior.
 *
 * Behavior matrix:
 *
 * | daemon config                  | route opts   | result          |
 * | ------------------------------ | ------------ | --------------- |
 * | token configured               | any          | passthrough (1) |
 * | trusted loopback primary       | any          | passthrough     |
 * | no token, authenticated LAN    | strict=true  | passthrough     |
 * | no token, non-trusted request  | strict=true  | 401 + code      |
 * | no token                       | strict=false | passthrough     |
 *
 * (1) Any token configuration makes the global `bearerAuth` reject missing
 *     credentials before a request can reach this gate, so the gate is
 *     redundant but harmless.
 *
 * The 401 body uses `code: 'token_required'` (distinct from
 * `bearerAuth`'s plain `Unauthorized` shape) so SDK clients can branch
 * on it: surface a "this deployment needs the daemon to be configured with
 * a token" hint rather than a
 * generic auth failure. Pre-flight via `/capabilities.features.require_auth`
 * still requires a successful unauthenticated `/capabilities` call,
 * which is only possible when the daemon has not enforced auth — so
 * the gate's own 401 is the discovery surface for routes that opt in
 * to strict mode on otherwise-open daemons.
 *
 * 日本語
 * ルート単位の変更系（mutation）ゲート。
 *
 * 状態を変更するすべてのルートが 1 つの関門を共有するための、単一の変更系ゲート用ヘルパー。
 * ルートは `strict: true` を指定することで運用者権限を強制でき、従来の非 strict の挙動は変わらない。
 *
 * 挙動の対応表:
 *
 * | デーモン設定                       | ルートのオプション | 結果            |
 * | ---------------------------------- | ------------------ | --------------- |
 * | トークン設定あり                   | 任意               | 素通し (1)      |
 * | 信頼済みループバックの primary     | 任意               | 素通し          |
 * | トークンなし、認証済み LAN         | strict=true        | 素通し          |
 * | トークンなし、信頼されないリクエスト | strict=true      | 401 + code      |
 * | トークンなし                       | strict=false       | 素通し          |
 *
 * (1) トークンが設定されていれば、リクエストがこのゲートに届く前にグローバルな `bearerAuth` が認証情報の
 * 欠如を拒否するので、このゲートは冗長だが無害。
 *
 * 401 の本文は `code: 'token_required'` を使う（`bearerAuth` の素の `Unauthorized` とは区別される）ので、
 * SDK クライアントはそれで分岐できる: 一般的な認証失敗ではなく「このデプロイではデーモンにトークンを設定する
 * 必要がある」というヒントを表示できる。`/capabilities.features.require_auth` による事前確認には、
 * 認証なしの `/capabilities` 呼び出しが成功する必要があり、それはデーモンが認証を強制していないときだけ
 * 可能 — したがって、それ以外は開放されたデーモン上で strict モードを選んだルートにとっては、
 * このゲート自身の 401 が発見手段になる。
 */
export interface MutationGateOptions {
  /**
   * When true, this route requires operator authority: bearer or pairing
   * credentials, or a primary-listener request in trusted-loopback mode.
   * Used by high-impact mutation routes (memory, file edit, tool enable,
   * MCP restart, device-flow auth).
   * Defaults to false so existing routes can adopt the helper without
   * behavior change.
   *
   * 日本語
   * true のとき、このルートは運用者権限を要求する: Bearer またはペアリングの認証情報、もしくは
   * 信頼済みループバックモードでの primary リスナーからのリクエスト。影響の大きい変更系ルート
   * （メモリ、ファイル編集、ツール有効化、MCP 再起動、デバイスフロー認証）で使われる。
   * 既存ルートが挙動を変えずにこのヘルパーを採用できるよう、デフォルトは false。
   */
  strict?: boolean;
}

export interface CreateMutationGateDeps {
  /** Was the daemon configured with a bearer token? （デーモンに Bearer トークンが設定されているか） */
  tokenConfigured: boolean;
  /** Was `--require-auth` passed at boot? （起動時に `--require-auth` が渡されたか） */
  requireAuth: boolean;
  /**
   * Does the primary listener trust all loopback callers? Defaults to false so
   * direct users of this exported helper fail closed until they opt in.
   *
   * 日本語
   * primary リスナーがすべてのループバックの呼び出し元を信頼するか。この公開ヘルパーを直接使う側が
   * 明示的にオプトインするまで安全側（fail closed）に倒れるよう、デフォルトは false。
   */
  trustedLoopbackMode?: boolean;
}

/**
 * Build a route-scoped mutation gate factory. Returns a function that
 * — given `MutationGateOptions` — yields an Express `RequestHandler`.
 *
 * Callers cache the factory at app construction time and invoke it per
 * route, e.g.:
 *
 *   const mutate = createMutationGate({ tokenConfigured, requireAuth });
 *   app.post('/workspace/memory', mutate({ strict: true }), handler);
 *   app.post('/session', mutate(), handler);
 *
 * The factory is hot-path-friendly: the strict-passthrough decision is
 * made once at construction and the returned handler is a cheap closure.
 *
 * 日本語
 * ルート単位の変更系ゲートのファクトリを組み立てる。`MutationGateOptions` を受け取って Express の
 * `RequestHandler` を返す関数を返す。
 *
 * 呼び出し側はアプリ構築時にファクトリをキャッシュし、ルートごとに呼び出す（上の例を参照:
 * `/workspace/memory` は strict、`/session` は非 strict）。
 *
 * ファクトリはホットパス向き: strict の素通し判定は構築時に 1 回だけ行われ、返されるハンドラーは
 * 軽量なクロージャ。
 *
 * 【補足】関数を返す関数（高階関数）。Java でいえば設定を保持したファクトリが Filter インスタンスを
 * 返すイメージ。主な利用元は packages/cli/src/serve/server.ts の createServeApp()。
 */
export function createMutationGate(
  deps: CreateMutationGateDeps,
): (opts?: MutationGateOptions) => RequestHandler {
  // When the global gate is already enforcing bearer auth (token set
  // via --token / env), every
  // request that reaches the route handler has already passed
  // `bearerAuth`. The mutation gate becomes a passthrough — return a
  // pre-built no-op so we don't allocate one closure per route call.
  // グローバルなゲートが既に Bearer 認証を強制している場合（--token / 環境変数でトークン設定）、
  // ルートハンドラーに届くリクエストはすべて `bearerAuth` を通過済み。変更系ゲートは素通しになるので、
  // ルートの呼び出しごとにクロージャを作らないよう、事前に作った何もしないハンドラーを返す。
  const passthrough: RequestHandler = (
    _req: Request,
    _res: Response,
    next: NextFunction,
  ) => next();
  if (deps.tokenConfigured) {
    return () => passthrough;
  }
  const trustedLoopbackMode =
    deps.trustedLoopbackMode === true && deps.requireAuth === false;
  // Without a configured token, non-strict routes preserve their existing
  // open behavior. Strict routes accept trusted primary-listener requests and
  // real listener-scoped credentials, then fail closed everywhere else.
  //
  // Body-parser ordering: the strict 401
  // fires AFTER `express.json()` because the gate is per-route
  // middleware, not app-level. On non-trusted no-token deployments a strict
  // route therefore parses the request body before refusing it —
  // bounded by `express.json({limit: '10mb'})` × `--max-connections`
  // (256 default). Production non-loopback entry points are already bearer
  // gated before parsing; direct embeds own their listener boundary. The
  // worst case is
  // ~2.5 GB transient on a fully-saturated listener. The strict routes
  // Wave 4 actually adds (memory writes / file edits / device-flow
  // auth) carry small bodies in legitimate use, so the parsing-cost
  // amplification isn't a production hot path. If a future strict
  // route accepts large bodies, lift its gate to app-level (maintain a
  // strict-path Set in `createServeApp` and check it before
  // `express.json()`); tracked as a Wave 4 follow-up rather than
  // re-architecting the helper here.
  //
  // Allocation symmetry: cache the strict
  // denier alongside `passthrough` so a route table with N strict
  // routes doesn't allocate N identical closures. The auth.test.ts
  // identity assertion anchors this — a future change that loses the
  // cache is visible.
  //
  // 日本語
  // トークンが設定されていない場合、非 strict のルートは従来の開放された挙動を保つ。strict のルートは
  // 信頼済みの primary リスナーからのリクエストと、本物のリスナー単位の認証情報を受け入れ、それ以外は
  // すべて安全側に拒否する。
  //
  // ボディパーサーの順序: このゲートはアプリレベルではなくルート単位のミドルウェアなので、strict の 401 は
  // `express.json()` の「後」に発火する。したがって信頼されないトークン無しのデプロイでは、strict ルートは
  // 拒否する前にリクエストボディを解析してしまう — 上限は `express.json({limit: '10mb'})` ×
  // `--max-connections`（デフォルト 256）。本番の非ループバックの入口は解析前に Bearer ゲートがかかっており、
  // 直接組み込む利用者は自分でリスナー境界を管理する。最悪ケースはリスナーが完全に飽和したときの
  // 一時的な約 2.5 GB。Wave 4 で実際に追加される strict ルート（メモリ書き込み / ファイル編集 / デバイスフロー
  // 認証）は正当な利用では小さなボディしか運ばないので、解析コストの増幅は本番のホットパスではない。
  // 将来 strict ルートが大きなボディを受け付けるなら、そのゲートをアプリレベルに引き上げる
  // （`createServeApp` で strict パスの Set を保持し、`express.json()` の前に確認する）。ここでヘルパーを
  // 作り直すのではなく、Wave 4 の後続作業として追跡している。
  //
  // 確保の対称性: N 個の strict ルートを持つルート表が同一のクロージャを N 個作らないよう、strict 用の拒否
  // ハンドラーも `passthrough` と並べてキャッシュする。auth.test.ts の同一性アサーションがこれを固定しており、
  // 将来キャッシュが失われる変更があれば検出できる。
  const strictDenier: RequestHandler = (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    if (requestHasOperatorAuthority(req, trustedLoopbackMode)) {
      next();
      return;
    }
    // Only list remediations that work standalone. `--require-auth` is
    // paired-required-with-a-token at boot (`run-qwen-serve.ts` refuses
    // to start with the flag set but no token), so naming it as a
    // third standalone option here would loop the operator into a
    // different boot error. Configuring a token via `QWEN_SERVER_TOKEN`
    // or `--token` IS the fix; the operator can decide separately
    // whether to also harden loopback with `--require-auth`.
    // 単独で効く対処だけを列挙する。`--require-auth` は起動時にトークンとの併用が必須
    // （`run-qwen-serve.ts` はフラグがあってトークンが無いと起動を拒否する）なので、ここで 3 つ目の単独の
    // 選択肢として挙げると、運用者を別の起動エラーへ誘導してしまう。`QWEN_SERVER_TOKEN` か `--token` で
    // トークンを設定することこそが修正であり、ループバックを `--require-auth` でさらに堅くするかは
    // 運用者が別途判断すればよい。
    res.status(401).json({
      error:
        'This route requires the daemon to be configured with a bearer ' +
        'token. Set QWEN_SERVER_TOKEN or pass --token to enable bearer ' +
        'auth.',
      code: 'token_required',
    });
  };
  return (opts: MutationGateOptions = {}): RequestHandler =>
    opts.strict ? strictDenier : passthrough;
}
