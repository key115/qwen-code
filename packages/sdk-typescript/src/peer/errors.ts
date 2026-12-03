/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Why a peer endpoint could not start, or can no longer act.
 *
 * - `invalid-name`: the name is blank once flattened to one line.
 * - `invalid-kind`: the kind is not lowercase ASCII letters, digits and
 *   dashes of at most 16 characters starting with a letter.
 * - `invalid-session-id`: the session id is blank.
 * - `invalid-controller-token`: the controller token is not a token a
 *   session would consider — empty, or without the `qpc_` prefix — or a
 *   controller send was asked of an endpoint started without one.
 * - `unsupported-platform`: this platform has no UNIX domain sockets the
 *   endpoint knows how to place.
 * - `bind-failed`: no candidate socket path could be bound.
 * - `registry-unwritable`: the session record could not be written.
 * - `closed`: the endpoint was closed.
 *
 * 日本語
 * ピアエンドポイント（peer endpoint）が起動できなかった理由、またはもう動作できない理由を表すコード。
 *
 * - `invalid-name`: 名前を 1 行に平坦化（flatten）すると空になる。
 * - `invalid-kind`: kind が「英小文字で始まり、英小文字・数字・ダッシュのみ、16 文字以内」を満たさない。
 * - `invalid-session-id`: セッション ID が空。
 * - `invalid-controller-token`: コントローラートークンがセッション側で検討対象にならない形式
 *   （空、または `qpc_` 接頭辞がない）。あるいはトークンなしで起動したエンドポイントに
 *   コントローラー送信（controller send）を求めた。
 * - `unsupported-platform`: このプラットフォームでは、エンドポイントが配置方法を知っている
 *   UNIX ドメインソケットが使えない（例: Windows）。
 * - `bind-failed`: 候補のソケットパスのどれにも bind できなかった。
 * - `registry-unwritable`: セッションレコード（セッション登録簿のファイル）を書き込めなかった。
 * - `closed`: エンドポイントは既に close された。
 *
 * 【補足】TypeScript の文字列リテラルのユニオン型は、Java の enum に近い役割を果たす。
 * 実行時は単なる文字列なので、`switch (error.code)` で分岐でき、存在しない値はコンパイルエラーになる。
 */
export type PeerEndpointErrorCode =
  | 'invalid-name'
  | 'invalid-kind'
  | 'invalid-session-id'
  | 'invalid-controller-token'
  | 'unsupported-platform'
  | 'bind-failed'
  | 'registry-unwritable'
  | 'closed';

// 【補足】PeerEndpoint.start() / send() などが失敗したときに投げる専用例外。
// 呼び出し側は `error instanceof PeerEndpointError` で判定し、`code` で理由を機械的に判別できる。
// `readonly code` はコンストラクタ引数に修飾子を付けた「パラメータプロパティ」で、
// Java でいう final フィールド宣言とコンストラクタでの代入を 1 行で書いたもの。
export class PeerEndpointError extends Error {
  constructor(
    readonly code: PeerEndpointErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PeerEndpointError';
  }
}

// 【補足】catch した値（unknown 型）を人が読めるメッセージ文字列に変換する補助関数。
// JS では Error 以外（文字列や数値など）も throw できるため、instanceof で分けて扱う。
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
