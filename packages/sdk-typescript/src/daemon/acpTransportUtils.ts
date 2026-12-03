/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// ---------------------------------------------------------------------------
// Shared helpers for ACP transports
// ---------------------------------------------------------------------------
// Extracted from AcpWsTransport and AcpHttpTransport to avoid
// duplicated code and ensure consistent behavior.
//
// 日本語
// ACP トランスポート共通のヘルパー群。
// AcpWsTransport と AcpHttpTransport から切り出したもの。コードの重複を避け、
// 両者の振る舞いを揃えるため。
// ---------------------------------------------------------------------------
// 【補足】このファイルの役割: SDK の DaemonClient は本来 REST（`fetch('/session/...')`）で
// デーモンと話すが、ACP（Agent Client Protocol、JSON-RPC ベース）トランスポートを使う場合は
// 「REST のパス + メソッド」を JSON-RPC の呼び出しに読み替え、結果を Response に戻す必要がある。
// ここにはその読み替えで使う小さな関数を集めている:
//   - matchRoute: パス → acpRouteTable.ts の ROUTE_TABLE のマッピング検索
//   - synthesizeResponse: JSON-RPC の結果から疑似的な fetch Response を作る
//   - jsonRpcErrorToHttpStatus*: JSON-RPC エラーコード → HTTP ステータス変換
//   - composeAbortSignals / mergeHeaders: 中断シグナル・ヘッダーの合成
// 主な利用元: AcpHttpTransport.ts の fetch()、AcpWsTransport.ts、DaemonClient.ts（composeAbortSignals）。
// ---------------------------------------------------------------------------

import { ROUTE_TABLE, type RouteMapping } from './acpRouteTable.js';

/**
 * Match a URL path + HTTP method against the shared route table.
 *
 * 日本語
 * URL パスと HTTP メソッドの組を共通ルートテーブルと照合する。
 * 【補足】ROUTE_TABLE を先頭から順に調べ、最初に一致したエントリを返す（先勝ち）。
 * 戻り値の segments は正規表現のキャプチャ（例: `/session/abc/prompt` の `abc`）を
 * URL デコードした配列で、後でマッピング側が JSON-RPC の params を組み立てるのに使う。
 * どれにも一致しなければ null（呼び出し側は 404 を合成して返す）。
 */
export function matchRoute(
  path: string,
  httpMethod: string,
): { mapping: RouteMapping; segments: string[] } | null {
  for (const route of ROUTE_TABLE) {
    if (route.httpMethod !== httpMethod) continue;
    const m = path.match(route.pattern);
    if (m) {
      // Groups 1..N are the captured segments.
      // （訳）グループ 1..N がキャプチャされたパスの各セグメント。m[0] はマッチ全体なので捨てる。
      const segments = Array.from(m).slice(1).map(decodeURIComponent);
      return { mapping: route.mapping, segments };
    }
  }
  return null;
}

/**
 * Create a synthetic `Response` object from a status code and body.
 *
 * 日本語
 * ステータスコードとボディから、合成（synthetic）の `Response` オブジェクトを作る。
 * 【補足】ACP では実際の HTTP レスポンスが存在しないため、呼び出し側（fetch を期待するコード）が
 * そのまま `res.json()` / `res.status` を使えるよう、標準の Response を組み立てて返す。
 * body が null の場合（例: 204 No Content）はボディ無し・content-type 無しになる。
 */
export function synthesizeResponse(status: number, body: unknown): Response {
  const bodyStr = body !== null ? JSON.stringify(body) : '';
  const headers: Record<string, string> = {};
  if (bodyStr) {
    headers['content-type'] = 'application/json';
  }
  return new Response(bodyStr || null, { status, headers });
}

/**
 * Map a JSON-RPC error code to an HTTP status code.
 *
 * 日本語
 * JSON-RPC のエラーコードを HTTP ステータスコードに変換する。
 * 【補足】data（エラー詳細）を見ない簡易版。詳細を考慮する場合は下の ...WithData を使う。
 */
export function jsonRpcErrorToHttpStatus(code: number): number {
  return jsonRpcErrorToHttpStatusWithData(code);
}

// 【補足】JSON-RPC エラーの data に含まれる errorKind も考慮して HTTP ステータスを決める。
// セッションがアーカイブ済み・アーカイブ中・競合中の場合は REST 版デーモンと同じ 409 Conflict を返し、
// トランスポートの違い（REST / ACP）で呼び出し側のエラー処理が変わらないようにしている。
export function jsonRpcErrorToHttpStatusWithData(
  code: number,
  data?: unknown,
): number {
  if (
    isRecord(data) &&
    (data['errorKind'] === 'session_archived' ||
      data['errorKind'] === 'session_conflict' ||
      data['errorKind'] === 'session_archiving')
  ) {
    return 409;
  }
  // JSON-RPC error code → HTTP status mapping.
  // -32600 = invalid request → 400
  // -32601 = method not found → 404
  // -32602 = invalid params → 400
  // -32603 = internal error → 500
  // -32700 = parse error → 400
  //
  // 日本語
  // JSON-RPC エラーコード → HTTP ステータスの対応表:
  // -32600 = 不正なリクエスト → 400
  // -32601 = メソッドが存在しない → 404
  // -32602 = 不正なパラメータ → 400
  // -32603 = 内部エラー → 500
  // -32700 = パースエラー → 400
  if (code === -32601) return 404;
  if (code === -32600 || code === -32602 || code === -32700) return 400;
  if (code === -32603) return 500;
  // Application-specific error codes. Use 500 as default.
  // （訳）アプリケーション固有のエラーコードはデフォルトで 500 とする。
  return 500;
}

/**
 * Type guard for plain objects.
 *
 * 日本語
 * プレーンなオブジェクトかどうかを判定する型ガード。
 * 【補足】戻り値型 `value is Record<string, unknown>` が TypeScript の型ガード構文。
 * true が返った分岐の中では value をオブジェクトとして扱える（Java の instanceof 後のキャストが不要になるイメージ）。
 * null と配列は typeof が 'object' になるため明示的に除外している。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Compose multiple `AbortSignal` instances into one that aborts when
 * ANY of the inputs aborts. Uses `AbortSignal.any()` when available
 * (Node 20+), otherwise falls back to a manual wiring approach.
 *
 * 日本語
 * 複数の `AbortSignal` を、どれか 1 つでも中断されたら中断される 1 つのシグナルに合成する。
 * 使える環境（Node 20 以降）では `AbortSignal.any()` を使い、無ければ手動で配線する。
 * 【補足】例: 呼び出し元が渡したキャンセル用シグナルと、SDK 内部のタイムアウト用シグナルを
 * 合成して fetch に渡す（DaemonClient.ts や AcpHttpTransport.ts の接続処理で使用）。
 * 手動版の手順:
 *   1. 新しい AbortController を作る。
 *   2. 各入力シグナルが既に中断済みなら、即座に同じ理由（reason）で中断して返す。
 *   3. そうでなければ各入力に 'abort' リスナーを登録し、発火したら合成側を中断する。
 *   4. 合成側が中断されたら全リスナーを解除する（detachAll）。解除しないと長寿命の
 *      シグナルにリスナーが溜まり続けメモリリークになる。
 */
export function composeAbortSignals(signals: AbortSignal[]): AbortSignal {
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  // 【補足】ランタイムに AbortSignal.any があればそれに任せる（型定義が古い環境でもコンパイルが通るよう unknown 経由でキャスト）。
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, signals);

  const ctrl = new AbortController();
  const cleanups: Array<() => void> = [];
  // 【補足】登録したリスナーの解除関数を溜めておき、まとめて実行する。
  const detachAll = () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        /* swallow （解除処理の例外は無視する） */
      }
    }
  };
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      detachAll();
      return ctrl.signal;
    }
    const onAbort = () => {
      ctrl.abort(s.reason);
      detachAll();
    };
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  ctrl.signal.addEventListener('abort', detachAll, { once: true });
  return ctrl.signal;
}

/**
 * Merge transport-specific headers with caller-provided headers from
 * `RequestInit`. Caller headers take precedence for any conflicts.
 *
 * 日本語
 * トランスポート固有のヘッダーと、呼び出し側が `RequestInit` で渡したヘッダーをマージする。
 * 衝突した場合は呼び出し側のヘッダーを優先する。
 * 【補足】Headers オブジェクトを経由するのでキー名は小文字に正規化される
 * （HTTP ヘッダー名は大文字小文字を区別しないため、`Authorization` と `authorization` の重複を防げる）。
 */
export function mergeHeaders(
  transportHeaders: Record<string, string>,
  initHeaders: HeadersInit | undefined,
): Record<string, string> {
  if (!initHeaders) return transportHeaders;

  const merged = new Headers(transportHeaders);
  new Headers(initHeaders).forEach((value, key) => {
    merged.set(key, value);
  });
  const headers: Record<string, string> = {};
  merged.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}
