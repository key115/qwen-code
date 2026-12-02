/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の JSON API 応答を、クライアントが
// `Accept-Encoding: gzip` を送ってきた場合に限り gzip 圧縮する Express ミドルウェア。
// Web Shell のセッション読み込みで数 MB になるトランスクリプト JSON の転送量を減らすのが目的。
// 呼び出し元: ./server.ts で `app.use(gzipJsonResponses())` として、認証・レート制限の後にマウントされる。
// 仕組み: res.send を差し替え（モンキーパッチ）、条件を満たすボディだけ非同期に zlib.gzip して送る。
// SSE（res.write で流すもの）や静的ファイル配信は res.send を通らないので影響を受けない。

import type { RequestHandler, Response } from 'express';
import { constants as zlibConstants, gzip } from 'node:zlib';

/**
 * Responses smaller than this skip compression: the gzip header/trailer (≈23
 * bytes) plus a compression pass cost more than the bytes they save on tiny
 * JSON payloads. Matches the 1 KiB default of the widely-deployed `compression`
 * middleware so behavior is familiar to reviewers.
 *
 * 日本語
 * これより小さい応答は圧縮しない。小さな JSON では、gzip のヘッダー/トレーラー（約 23 バイト）と
 * 圧縮処理のコストが、削減できるバイト数を上回るため。広く使われている `compression` ミドルウェアの
 * 既定値 1 KiB に合わせ、レビュアーにとって馴染みのある挙動にしている。
 */
export const GZIP_MIN_RESPONSE_BYTES = 1024;

export interface GzipJsonResponsesOptions {
  /** Bodies shorter than this many bytes are sent as identity. （このバイト数未満のボディは無圧縮（identity）で送る。） */
  threshold?: number;
}

/**
 * Parse an `Accept-Encoding` header and report whether `gzip` is acceptable.
 *
 * Tokens are `coding[;q=weight]` separated by commas (RFC 9110 §12.5.3).
 * `gzip;q=0` (or `q=0.000`) explicitly disables gzip and must be honored even
 * when the literal "gzip" substring is present, which is why a plain substring
 * check is not enough. Unlisted weights default to 1 (acceptable).
 *
 * 日本語
 * `Accept-Encoding` ヘッダーを解析し、`gzip` が受け入れ可能かを返す。
 *
 * トークンは `coding[;q=重み]` をカンマ区切りで並べたもの（RFC 9110 §12.5.3）。
 * `gzip;q=0`（や `q=0.000`）は gzip を明示的に拒否する指定であり、文字列 "gzip" が含まれていても
 * 尊重しなければならない。単純な部分文字列検索では不十分なのはこのため。重みの指定が無ければ 1（受け入れ可）。
 *
 * 【補足】例: "gzip, deflate" → true / "br;q=1, gzip;q=0" → false / "deflate" → false /
 * `*`（ワイルドカード）は gzip とみなさないので false（保守的な判定）。
 * headerValue が unknown 型なのは、Node の req.headers が string | string[] | undefined を取りうるため。
 */
export function acceptsGzip(headerValue: unknown): boolean {
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  for (const rawToken of headerValue.split(',')) {
    const parts = rawToken.trim().split(';');
    const coding = parts[0]?.trim().toLowerCase();
    if (coding !== 'gzip') continue;
    for (const param of parts.slice(1)) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const value = param
        .slice(eq + 1)
        .trim()
        .replace(/^"|"$/g, '');
      if (key === 'q' && Number.parseFloat(value) === 0) return false;
    }
    return true;
  }
  return false;
}

function isJsonContentType(contentType: unknown): boolean {
  if (typeof contentType !== 'string') return false;
  // Covers `application/json` and `application/json; charset=utf-8` — the only
  // shapes Express's res.json emits.
  // `application/json` と `application/json; charset=utf-8` を対象とする。
  // Express の res.json が出力するのはこの 2 形式だけ。
  return contentType.toLowerCase().startsWith('application/json');
}

/** 204/304 (and any 1xx) responses have no body to compress. （204/304（と 1xx 全般）の応答には圧縮すべきボディが無い。） */
function isNoBodyStatus(statusCode: number): boolean {
  return (
    statusCode === 204 ||
    statusCode === 304 ||
    (statusCode >= 100 && statusCode < 200)
  );
}

/**
 * Attachment (Content-Disposition) and range (Content-Range) responses must be
 * delivered byte-exact: the filename handling, partial-content math, and
 * client-side download progress all assume the identity representation.
 *
 * 日本語
 * 添付ファイル（Content-Disposition）や範囲指定（Content-Range）の応答はバイト単位で正確に
 * 届ける必要がある。ファイル名の扱い、部分コンテンツの計算、クライアント側のダウンロード進捗表示は、
 * いずれも無圧縮（identity）の表現を前提にしているため。
 */
function hasByteExactSemantics(res: Response): boolean {
  return (
    res.getHeader('Content-Disposition') !== undefined ||
    res.getHeader('Content-Range') !== undefined
  );
}

// 【補足】res.send に渡されたボディを圧縮対象の Buffer に揃える。undefined を返すと
// 呼び出し側（gzipAwareSend）は圧縮せずそのまま元の send に流す。
function coerceResponseBody(body: unknown): Buffer | undefined {
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  // Express 5 routes other shapes (objects, numbers) through res.json, which
  // re-enters res.send with the serialized string; nothing to do here.
  // Express 5 では、それ以外の形（オブジェクトや数値）は res.json を経由し、res.json が
  // シリアライズ済みの文字列で res.send を再度呼ぶ。そのためここでは何もしない（undefined を返す）。
  return undefined;
}

/**
 * Compress JSON API responses with gzip when the client asks for it (#6181).
 *
 * Web Shell session loads return multi-megabyte transcript JSON. On mobile /
 * bandwidth-constrained clients the uncompressed transfer is the dominant cost
 * of switching sessions, so the serve layer now negotiates gzip like any other
 * HTTP server. Browser `fetch` decompresses transparently — the client needs
 * no changes.
 *
 * Scope is deliberately narrow to keep the blast radius small:
 * - Mounted AFTER authentication and the rate limiter: 401/403/429 bodies are
 *   tiny and must not spend CPU on unauthenticated callers.
 * - Wraps `res.send` (the funnel Express's `res.json` flows through). SSE
 *   streams, `res.write`/`res.end` chunked responses, `res.sendFile`, and the
 *   Web Shell static/SPA mounts never pass through it and are untouched.
 * - Only `application/json` bodies at or above `threshold` bytes.
 * - Skips HEAD, no-body statuses, responses that already carry a
 *   `Content-Encoding`, and attachment/range downloads (byte-exact semantics).
 * - Compression runs on the async `zlib.gzip` callback path so the daemon's
 *   event loop keeps serving SSE frames while a large transcript is on the
 *   wire. Level stays at `Z_DEFAULT_COMPRESSION` (= 6): transcript JSON is
 *   highly repetitive text where level 6 captures nearly all of the win;
 *   higher levels cost noticeably more CPU on a local single-user daemon for
 *   marginal size savings.
 *
 * Every response that flows through the wrapper gets `Vary: Accept-Encoding`
 * so caches never reuse one client's identity/gzip representation for another.
 * On the compressed path the `ETag` set by Express is dropped instead of being
 * recomputed over the gzip bytes: one resource now legitimately has two
 * representations, and entity tags that ignore the encoding would collide.
 *
 * 日本語
 * クライアントが要求したときに、JSON API の応答を gzip で圧縮する（#6181）。
 *
 * Web Shell のセッション読み込みは数 MB のトランスクリプト JSON を返す。モバイルや帯域の
 * 限られたクライアントでは、無圧縮転送がセッション切り替えの主なコストになるため、serve 層でも
 * 他の HTTP サーバーと同じように gzip をネゴシエートするようにした。ブラウザの `fetch` は
 * 透過的に展開するので、クライアント側の変更は不要。
 *
 * 影響範囲（blast radius）を小さく保つため、適用範囲は意図的に狭くしている:
 * - 認証とレート制限の「後」にマウントする: 401/403/429 のボディは小さく、未認証の呼び出し元に
 *   CPU を使うべきではない。
 * - `res.send`（Express の `res.json` が通る集約点）だけを包む。SSE ストリーム、`res.write`/`res.end`
 *   によるチャンク応答、`res.sendFile`、Web Shell の静的/SPA 配信はここを通らず、影響を受けない。
 * - `threshold` バイト以上の `application/json` ボディだけが対象。
 * - HEAD、ボディを持たないステータス、既に `Content-Encoding` が付いた応答、
 *   添付/範囲ダウンロード（バイト単位の正確さが必要）はスキップする。
 * - 圧縮は非同期の `zlib.gzip` コールバック経路で行うので、大きなトランスクリプトを送っている間も
 *   デーモンのイベントループは SSE フレームを処理し続けられる。圧縮レベルは `Z_DEFAULT_COMPRESSION`（= 6）
 *   のまま: トランスクリプト JSON は繰り返しの多いテキストで、レベル 6 でほぼ全ての効果が得られる。
 *   それ以上のレベルは、ローカルの単一ユーザー向けデーモンでは僅かなサイズ削減のために CPU を
 *   目に見えて多く消費する。
 *
 * このラッパーを通る全ての応答に `Vary: Accept-Encoding` を付け、キャッシュが、あるクライアント向けの
 * 無圧縮/gzip 表現を別のクライアントに使い回すことがないようにする。圧縮経路では、Express が設定した
 * `ETag` を gzip バイト列で再計算せずに削除する: 1 つのリソースが正当に 2 つの表現を持つようになり、
 * エンコーディングを無視したエンティティタグでは衝突してしまうため。
 *
 * 【補足】戻り値は Express の RequestHandler（ミドルウェア関数）。処理の流れ:
 *   1. Accept-Encoding が gzip を許さないなら何もせず next()（res.send も差し替えない）。
 *   2. 許すなら、このリクエストの res.send だけを gzipAwareSend に差し替えて next()。
 *   3. 後続のルートが res.json/res.send を呼ぶと gzipAwareSend が走り、除外条件に当たれば元の send、
 *      当たらなければ非同期圧縮 → ヘッダー設定 → res.end(compressed) で送信する。
 */
export function gzipJsonResponses(
  options: GzipJsonResponsesOptions = {},
): RequestHandler {
  // 【補足】負の値や未指定は既定値 1024 にフォールバック（0 は「常に圧縮」として有効）。
  const threshold =
    options.threshold !== undefined && options.threshold >= 0
      ? options.threshold
      : GZIP_MIN_RESPONSE_BYTES;
  return function gzipJsonResponsesMiddleware(req, res, next) {
    if (!acceptsGzip(req.headers['accept-encoding'])) {
      // This client never negotiates gzip; leave its responses untouched
      // (zero per-request overhead, no Vary noise).
      // このクライアントは gzip を要求しないので応答には手を付けない
      // （リクエストごとのオーバーヘッドはゼロで、余計な Vary も付かない）。
      next();
      return;
    }
    // 【補足】元の send を bind で this 固定して退避し、res オブジェクト単位で send を上書きする
    // （Express のプロトタイプは書き換えないので他のリクエストには影響しない）。
    const originalSend = res.send.bind(res);
    res.send = function gzipAwareSend(body: unknown) {
      res.append('Vary', 'Accept-Encoding');
      // 【補足】以下の除外条件のどれかに当たれば圧縮せず元の send に委ねる（passthrough）。
      // headersSent/writableEnded は「既に誰かが送信済み」のケースで、二重送信を避けるための確認。
      const passthrough = (): Response => originalSend(body);
      const payload = coerceResponseBody(body);
      if (
        req.method === 'HEAD' ||
        res.headersSent ||
        res.writableEnded ||
        isNoBodyStatus(res.statusCode) ||
        res.getHeader('Content-Encoding') !== undefined ||
        hasByteExactSemantics(res) ||
        !isJsonContentType(res.getHeader('Content-Type')) ||
        payload === undefined ||
        payload.byteLength < threshold
      ) {
        return passthrough();
      }
      // Z_DEFAULT_COMPRESSION keeps the CPU/size balance the zlib authors
      // tuned for text payloads (see the doc comment above).
      // Z_DEFAULT_COMPRESSION は zlib の作者がテキスト向けに調整した CPU/サイズのバランスを保つ
      // （上の doc コメント参照）。
      // 【補足】gzip はコールバック形式の非同期 API（libuv のスレッドプールで実行）。この関数は
      // コールバックを待たずに下の `return res` へ進み、送信はコールバック内で行われる。
      gzip(
        payload,
        { level: zlibConstants.Z_DEFAULT_COMPRESSION },
        (error, compressed) => {
          if (error || res.headersSent || res.writableEnded) {
            // Another writer already won the race; only recover when the
            // response is still open, otherwise stay silent to avoid a
            // double-send ERR_HTTP_HEADERS_SENT.
            // 別の書き込み処理が先に送信してしまった（競合に負けた）。応答がまだ開いているときだけ
            // 元の send で復旧し、そうでなければ二重送信による ERR_HTTP_HEADERS_SENT を避けるため何もしない。
            if (!res.headersSent && !res.writableEnded) originalSend(body);
            return;
          }
          if (compressed.byteLength >= payload.byteLength) {
            // Incompressible payload — the identity body is smaller.
            // 圧縮が効かないペイロード — 無圧縮のボディのほうが小さい。
            originalSend(body);
            return;
          }
          res.removeHeader('ETag');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', String(compressed.byteLength));
          res.end(compressed);
        },
      );
      // res.send/res.json are chainable; the body is flushed asynchronously
      // by the gzip callback.
      // res.send/res.json はメソッドチェーン可能なので res を返す。ボディは gzip のコールバックで
      // 非同期に送出される。
      return res;
    };
    next();
  };
}
