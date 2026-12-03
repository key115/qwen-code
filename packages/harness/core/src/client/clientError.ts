/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The single error type raised by a client implementation.
 *
 * Every server operation in the api layer returns a non-nullable `Resp`, so a
 * failed call (transport error, non-2xx status, undecodable body, missing
 * credential) must surface as a thrown error rather than a `null` return. This
 * type carries the diagnostics a caller needs to react (which operation, the
 * HTTP status when there was one, and the server/client request id).
 *
 * 日本語
 * クライアント実装が送出する唯一のエラー型。
 *
 * API 層のサーバー操作はどれも null にならない `Resp` を返すので、失敗した呼び出し（通信エラー、2xx 以外の
 * ステータス、デコードできないボディ、資格情報の欠如）は `null` を返すのではなく例外として表面化させなければならない。
 * この型は、呼び出し側が対処するのに必要な診断情報（どの操作か、あれば HTTP ステータス、
 * サーバー/クライアントのリクエスト ID）を運ぶ。
 *
 * 【注意: 実装との差異】この説明は ClientError クラスについてのものだが、直後にあるのはオプション型
 * ClientErrorOptions の宣言なので、エディタのホバー表示ではこちらに付いてしまう。
 */

// 【補足】このファイルの役割: client/ 配下（カスタムプロバイダーの HTTP クライアント層）共通のエラー型 ClientError と、
// その code 定数、および任意の例外を ClientError に正規化する toClientError() を定義する。
// 主な利用元: client/impl/inference/inferenceSse.ts（SSE ストリーム読み取り）、client/utils/modelStreamTimeouts.ts、
// provider/impl/customModelInference.ts、provider/modelInferenceError.ts（上位層のエラーへ変換）、
// model-request/stream-interruption.ts（ストリーム中断の判定）。
// code は再試行可否などの判断に使う機械可読な分類（例: network_failure は再試行対象になりうる）。
export interface ClientErrorOptions {
  /** Stable machine-readable classification for callers that need recovery. （回復処理が必要な呼び出し側のための、安定した機械可読の分類コード） */
  readonly code?: string;
  /** The api operation name, e.g. `chatLike.submit`. （API 操作の名前。例: `chatLike.submit`） */
  readonly operation?: string;
  /** The HTTP status code, when the failure came from a server response. （失敗がサーバーの応答によるものである場合の HTTP ステータスコード） */
  readonly statusCode?: number;
  /** The server- or client-assigned request id, for cross-referencing logs. （サーバーまたはクライアントが割り当てたリクエスト ID。ログの突き合わせ用） */
  readonly requestId?: string;
  /** The underlying cause, when this error wraps another. （このエラーが別のエラーを包んでいる場合の、元の原因） */
  readonly cause?: unknown;
  /**
   * The full body of a non-2xx response, set only for requests built with
   * `captureErrorBody()`. Not truncated: callers may parse it (e.g. a
   * business error code), so truncate when putting it into a message.
   *
   * 日本語
   * 2xx 以外の応答のボディ全体。`captureErrorBody()` 付きで組み立てたリクエストでのみ設定される。
   * 切り詰めていない（呼び出し側が業務エラーコードなどを解析する可能性があるため）ので、
   * メッセージに含めるときは呼び出し側で切り詰めること。
   */
  readonly responseBody?: string;
  /**
   * The headers of a non-2xx response, for callers that react to protocol
   * hints (e.g. `retry-after`) without touching the discarded body.
   *
   * 日本語
   * 2xx 以外の応答のヘッダー。破棄されたボディに触れずに、プロトコル上のヒント
   * （例: `retry-after`）に反応したい呼び出し側のためのもの。
   */
  readonly responseHeaders?: Headers;
}

// 【補足】Error を継承した独自例外。オプションで与えられたフィールドだけを代入する
// （undefined のプロパティを作らないことで、ログ出力や JSON 化の結果をすっきりさせる意図と思われる【推測】）。
// cause は ES2022 の Error コンストラクタ第 2 引数 `{ cause }` で標準の Error.cause に設定する。
export class ClientError extends Error {
  readonly code?: string;
  readonly operation?: string;
  readonly statusCode?: number;
  readonly requestId?: string;
  readonly responseBody?: string;
  readonly responseHeaders?: Headers;

  constructor(message: string, options: ClientErrorOptions = {}) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'ClientError';
    if (options.code !== undefined) this.code = options.code;
    if (options.operation !== undefined) this.operation = options.operation;
    if (options.statusCode !== undefined) this.statusCode = options.statusCode;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.responseBody !== undefined) {
      this.responseBody = options.responseBody;
    }
    if (options.responseHeaders !== undefined) {
      this.responseHeaders = options.responseHeaders;
    }
  }
}

/**
 * `code` of a ClientError raised because the server's response could not be
 * decoded (invalid JSON, a frame of unknown shape, an event out of sequence).
 *
 * 日本語
 * サーバーの応答をデコードできなかった（不正な JSON、未知の形のフレーム、順序が不正なイベント）ために
 * 送出される ClientError の `code`。
 */
export const MALFORMED_RESPONSE_CODE = 'malformed_response';

/**
 * `code` of a ClientError raised because the connection failed while sending
 * the request or reading the response (DNS, connect, reset, timeout).
 *
 * 日本語
 * リクエスト送信中または応答読み取り中に接続が失敗した（DNS、接続、リセット、タイムアウト）ために
 * 送出される ClientError の `code`。
 */
export const NETWORK_FAILURE_CODE = 'network_failure';

// 【補足】ストリームが完了を示すイベントを受け取る前に終わった（途中で切れた）ことを表す code【推測】。
export const INCOMPLETE_STREAM_CODE = 'incomplete_stream';

/**
 * `code` of a ClientError raised because the response body exceeded the byte
 * limit the caller set for it.
 *
 * 日本語
 * 応答ボディが、呼び出し側の設定したバイト数の上限を超えたために送出される ClientError の `code`。
 */
export const RESPONSE_TOO_LARGE_CODE = 'response_too_large';

/**
 * Runtime (Node/undici/Bun) codes of connection and I/O failures, compared
 * upper-cased. Certificate validation failures are excluded: they are
 * configuration problems that every retry reproduces.
 *
 * 日本語
 * 接続・I/O の失敗を表すランタイム（Node/undici/Bun）のエラーコード。大文字化して比較する。
 * 証明書検証の失敗は含めない。それは設定の問題であり、何度再試行しても再現するからである。
 * 【補足】E* は Node の OS 由来のコード、UND_ERR_* は Node 内蔵の HTTP クライアント undici のコード、
 * CONNECTIONREFUSED などは Bun の fetch が使うコード。
 */
const NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENODATA',
  'ENOTFOUND',
  'ESERVFAIL',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'EPROTO',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_PROXY',
  'CONNECTIONREFUSED',
  'CONNECTIONCLOSED',
  'FAILEDTOOPENSOCKET',
]);

export interface ToClientErrorOptions {
  readonly operation: string;
  readonly requestId?: string;
  /** Once the caller has aborted, the failure is the cancellation itself. （呼び出し側が中断した後の失敗は、中断（キャンセル）そのものとして扱う） */
  readonly signal?: AbortSignal;
}

/**
 * Brings a failure raised while sending a request or reading its response
 * under the ClientError contract. ClientErrors and cancellations pass through
 * unchanged; anything else is wrapped with the original kept as `cause` and its
 * message kept verbatim, tagged {@link NETWORK_FAILURE_CODE} when a runtime
 * connection error code sits anywhere in its cause graph.
 *
 * 日本語
 * リクエスト送信中または応答読み取り中に発生した失敗を、ClientError の契約に沿わせる。
 * ClientError とキャンセル（中断）はそのまま通す。それ以外は元のエラーを `cause` に保持し、
 * メッセージもそのままにして包む。原因の連鎖（cause グラフ）のどこかにランタイムの接続エラーコードがあれば
 * {@link NETWORK_FAILURE_CODE} を付ける。
 *
 * 【補足】戻り値が unknown なのは、キャンセル（AbortError 等）を ClientError に変換せずそのまま返すため。
 * 呼び出し側は `throw toClientError(err, { operation })` のように使う。
 */
export function toClientError(
  error: unknown,
  options: ToClientErrorOptions,
): unknown {
  if (
    error instanceof ClientError ||
    options.signal?.aborted ||
    (error instanceof Error && error.name === 'AbortError')
  ) {
    return error;
  }
  return new ClientError(
    error instanceof Error ? error.message : String(error),
    {
      code: isNetworkFailure(error) ? NETWORK_FAILURE_CODE : undefined,
      operation: options.operation,
      requestId: options.requestId,
      cause: error,
    },
  );
}

/**
 * Walks `cause` and `AggregateError.errors` and trusts only machine-readable
 * markers: free-form text must never turn an arbitrary error into a network
 * failure. A `TimeoutError` reaching here is a transport deadline, since a
 * caller abort has already passed through.
 *
 * 日本語
 * `cause` と `AggregateError.errors` をたどり、機械可読な目印（code / name）だけを信用する。
 * 自由形式のテキスト（メッセージ文字列）によって、任意のエラーがネットワーク障害扱いになってはならない。
 * ここに届いた `TimeoutError` は通信層の期限切れである（呼び出し側の中断は既に通過済みのため）。
 *
 * 【補足】幅優先探索（キュー pending）で原因の木をたどり、seen（訪問済み集合）で循環参照による無限ループを防ぐ。
 */
function isNetworkFailure(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const current = pending.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    const { code, name, cause, errors } = current as {
      code?: unknown;
      name?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code.toUpperCase())) {
      return true;
    }
    if (name === 'TimeoutError') return true;
    if (cause !== undefined) pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return false;
}
