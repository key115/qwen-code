/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// ---------------------------------------------------------------------------
// Bearer read face — the token that goes on the Authorization header
//
// A plain value with no kind attached: which identity the token belongs to is
// a login-state question and is read through the UserInfoResolver instead.
//
// 日本語
// Bearer の読み取り面 — Authorization ヘッダーに載せるトークン
//
// 種別情報を持たない単なる値。そのトークンがどの ID（ユーザー）に属するかはログイン状態の問題であり、
// 代わりに UserInfoResolver を通して読む。
// ---------------------------------------------------------------------------

// 【補足】このファイルの役割: リクエストの `Authorization: Bearer <token>` に使うトークンを取り出す
// インターフェース。利用側は client/pipeline/valve/bearerValve.ts と client/request/customRequestBuilder.ts、
// 実装例は qwen/subscription/provider.ts（トークンのローテーション・401 時の再取得に対応）。

/**
 * Read face over the active request bearer. `undefined` when no credential is
 * projected (anonymous).
 *
 * 日本語
 * 現在のリクエスト用 Bearer トークンを読むためのインターフェース。資格情報が無い（匿名）場合は `undefined`。
 */
export interface BearerResolver {
  getBearer(): string | undefined;
  /**
   * Optional asynchronous read for rotating credentials; valves prefer it
   * over the synchronous read when present.
   *
   * 日本語
   * ローテーションする資格情報向けの、任意実装の非同期読み取り。実装されていれば、
   * バルブ（valve）は同期版よりこちらを優先して使う。
   * 【補足】`?()` はオプショナルメソッドで、呼び出し側は `resolver.getBearerAsync?.()` のように存在確認してから呼ぶ。
   */
  getBearerAsync?(): Promise<string | undefined>;
  /**
   * Optional one-shot renewal when a request was rejected with HTTP 401.
   * `rejectedToken` is what the peer refused, so an already-rotated
   * credential is reused instead of refreshed twice.
   *
   * 日本語
   * リクエストが HTTP 401 で拒否されたときの、任意実装の一度きりの更新処理。
   * `rejectedToken` は相手側が拒否したトークン。これを渡すことで、既に（並行する別リクエストにより）
   * ローテーション済みなら二重に更新せず、新しいトークンを再利用できる。
   */
  refreshBearer?(rejectedToken?: string): Promise<string | undefined>;
}
