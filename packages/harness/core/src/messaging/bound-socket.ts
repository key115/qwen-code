/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Where *this* process listens.
 *
 * Its own module because both halves of the transport need the answer and they
 * already point at each other: the server hands receipts to the client, so the
 * client cannot import the server back. Keeping the state here is what lets one
 * definition serve both instead of each deriving its own.
 *
 * The distinction this exists to hold is between two questions that used to have
 * one answer:
 *
 * - *Where do I listen?* — this module. Set by a successful bind, cleared on
 *   close, never inherited.
 * - *Where does the session that spawned me listen?* — `ENV_MESSAGING_SOCKET`.
 *   A child inherits it and no bind-failure path clears it.
 *
 * Answering the first with the second is what made a non-bound child sign its
 * messages with its parent's address, so anything about *this* process must come
 * from here.
 *
 * 日本語
 * *このプロセス自身* がどこで待ち受けて（listen して）いるか。
 *
 * 独立したモジュールにしているのは、トランスポートの両側（サーバーとクライアント）がこの答えを
 * 必要とし、しかも両者は既に互いを参照しているからだ。サーバーはクライアントに受領通知（receipt）を
 * 渡すので、クライアントからサーバーを import し返すことはできない（循環参照になる）。状態を
 * ここに置くことで、それぞれが独自に導出するのではなく 1 つの定義を両方で使える。
 *
 * このモジュールが区別を保つためにあるのは、以前は同じ答えで済ませていた次の 2 つの問いである:
 *
 * - *自分はどこで待ち受けているか？* — このモジュール。bind 成功時に設定され、close で
 *   クリアされ、子プロセスへは決して継承されない。
 * - *自分を起動したセッションはどこで待ち受けているか？* — 環境変数 `ENV_MESSAGING_SOCKET`。
 *   子プロセスはこれを継承し、bind 失敗の経路でもクリアされない。
 *
 * 前者の問いに後者の答えを使ったことで、bind していない子プロセスが親のアドレスで
 * メッセージに署名してしまう不具合が起きた。だから *このプロセス* に関することは必ずここから取得する。
 *
 * 【補足】このファイルの役割: セッション間メッセージング（cross-session messaging）で使う
 * Unix ドメインソケット（UDS）のパスを、プロセス内のモジュール変数として保持するだけの小さな状態置き場。
 * 設定: messaging/uds-server.ts（bind / close 時）。参照: messaging/uds-client.ts（送信元アドレスの決定）、
 * messaging/peer-listing.ts（自分自身を一覧から除くなど）。
 */

/** Set once a bind succeeds, cleared on close. （bind 成功時に一度設定され、close でクリアされる） */
let boundSocketPath: string | undefined;

/** The socket this process is listening on, or undefined when it never bound. （このプロセスが待ち受けているソケット。一度も bind していなければ undefined） */
export function boundMessagingSocket(): string | undefined {
  return boundSocketPath;
}

/**
 * Records the outcome of a bind.
 *
 * 日本語
 * bind の結果を記録する。
 *
 * @internal Called by the bind and close paths, and by tests that need to stand
 * in for a session other than the one they bound.
 * （bind と close の処理経路、および自分が bind したものとは別のセッションになりすます必要がある
 * テストから呼ばれる）
 */
export function setBoundMessagingSocket(socketPath: string | undefined): void {
  boundSocketPath = socketPath;
}
