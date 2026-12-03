/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ネットワーク送信の失敗を「どの段階（phase）で失敗したか」に分類するユーティリティ群。
// 分類結果は再試行・フェイルオーバーの安全性判断に使う。要点は「要求バイトが相手に届いた可能性があるか」:
// 届く前（dns / proxy_connect / connect / tls）なら非冪等要求でも再送できるが、届いた可能性があれば冪等要求しか再送できない。
// 主な呼び出し元: pipeline/valve/retryValve.ts（readNetworkFailurePhase / isPreRequestFailurePhase / isTlsCertRouteFailure）、
// pipeline/valve/endpointValve.ts と ipValve.ts（isNetworkFailureAbort）、provider/impl/customModelInference.ts。
// 判定の優先順位: (1) エラーに明示された phase プロパティ → (2) Node/undici/Bun のエラーコード → (3) メッセージ断片。
// メッセージ判定は実行環境ごとの文言の揺れを吸収するためのフォールバック。
import {
  collectErrorCodes,
  collectErrorMessages,
  collectErrorObjects,
  isAbortErrorDeep,
} from '../../utils/errors.js';
import { isProtocolLimitError } from '../../utils/protocol-limits.js';
import { NETWORK_FAILURE_CODE } from '../clientError.js';

// 【補足】失敗段階の一覧（文字列リテラルのユニオン型）。おおむね送信の時系列順:
//   request_build（組み立て）→ dns（名前解決）→ proxy_connect（プロキシ接続）→ connect（TCP 接続）→ tls（TLS ハンドシェイク）→
//   request_write（要求送信）→ response_headers（応答ヘッダー待ち）→ http_status（エラーステータス）→
//   first_byte / first_event / first_payload（最初のデータ待ち）→ stream_idle / body（本文受信中）→
//   protocol（プロトコル上限違反等）/ timeout（期限切れ）/ abort（中断）/ unknown（不明）。
export type NetworkFailurePhase =
  // Local failure while assembling the request: nothing was sent, the runtime
  // rejected the request the client tried to build (e.g. a header value that is
  // not a valid ByteString). Deterministic, so no route or retry can fix it.
  //
  // 日本語
  // リクエスト組み立て中のローカルな失敗: 何も送信されておらず、クライアントが作ろうとした要求を実行環境が
  // 拒否した（例: ヘッダー値が有効な ByteString でない）。決定的（何度やっても同じ）なので、経路変更や再試行では直らない。
  | 'request_build'
  | 'dns'
  | 'proxy_connect'
  | 'connect'
  | 'tls'
  | 'request_write'
  | 'response_headers'
  | 'http_status'
  | 'first_byte'
  | 'first_event'
  | 'first_payload'
  | 'stream_idle'
  | 'body'
  | 'protocol'
  | 'timeout'
  | 'abort'
  | 'unknown';

// 【補足】callerSignal: 呼び出し側の中断シグナル（中断済みなら最優先で abort/timeout と判定）。
// deadlineSignal: 期限用のシグナル（中断済みなら timeout と判定）。
export interface NetworkFailurePhaseOptions {
  callerSignal?: AbortSignal;
  deadlineSignal?: AbortSignal;
}

// 【補足】以下は段階ごとのエラーコード集合。コードは大文字化して比較する。
const DNS_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'EAI_FAIL',
  'ENODATA',
  'ENOTFOUND',
  'ESERVFAIL',
]);

const CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'CONNECTIONREFUSED', // Bun's ConnectionRefused, normalized to uppercase. （Bun の ConnectionRefused を大文字に正規化したもの。）
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

// These codes are ambiguous: they commonly arrive after request bytes were
// committed while waiting for response headers. Classifying them as connect
// failures would allow non-idempotent requests to be replayed on another IP.
//
// 日本語
// これらのコードは曖昧: 要求バイトが送信済みで、応答ヘッダーを待っている間に届くことが多い。
// 接続失敗（connect）に分類すると、非冪等な要求が別 IP で再送されてしまう恐れがある。
// 【補足】そのため下の判定では 'response_headers'（送信済みの可能性あり）として扱う。
const AMBIGUOUS_POST_COMMIT_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNRESET',
  'UND_ERR_SOCKET',
]);

const REQUEST_WRITE_ERROR_CODES = new Set(['EPIPE']);
const RESPONSE_HEADERS_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT']);
const BODY_TIMEOUT_CODES = new Set(['UND_ERR_BODY_TIMEOUT']);

// 【補足】TLS 証明書検証の失敗コード。証明書エラーは同じ経路で再試行しても直らないため、RetryValve は再送しない。
const TLS_CERTIFICATE_ERROR_CODES = new Set([
  'CERT_UNTRUSTED',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const TLS_ERROR_CODES = new Set([
  ...TLS_CERTIFICATE_ERROR_CODES,
  'EPROTO',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_TLS_RENEGOTIATION_DISABLED',
  'ERR_SSL_BAD_RECORD_MAC',
  'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
  'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

const PROXY_ERROR_CODES = new Set(['UND_ERR_PROXY']);
const ABORT_ERROR_CODES = new Set(['ABORT_ERR', 'UND_ERR_ABORTED']);

// Runtimes reject a request the client assembled incorrectly before opening a
// socket: Node's http layer uses these codes for illegal header content.
// 実行環境は、クライアントが誤って組み立てた要求をソケットを開く前に拒否する: Node の http 層は
// 不正なヘッダー内容に対してこれらのコードを使う。
const REQUEST_BUILD_ERROR_CODES = new Set([
  'ERR_INVALID_CHAR',
  'ERR_INVALID_HTTP_TOKEN',
  'ERR_HTTP_INVALID_HEADER_VALUE',
]);

// undici's fetch has no error code for this: it throws a bare TypeError from the
// WebIDL ByteString conversion when a header value carries a code point above
// 255 (a non-ASCII machine hostname, a localized custom header, ...). Bun uses
// `Header '<name>' has invalid value: '<value>'`, also without a code. grpc-js
// reports its metadata validation failure as "illegal characters".
//
// 日本語
// undici の fetch にはこの失敗のエラーコードが無い: ヘッダー値に 255 を超えるコードポイント
// （非 ASCII のマシンホスト名、ローカライズされた独自ヘッダーなど）が含まれると、WebIDL の ByteString 変換から
// 素の TypeError を投げる。Bun は `Header '<name>' has invalid value: '<value>'` という文言で、やはりコードが無い。
// grpc-js はメタデータ検証の失敗を "illegal characters" と報告する。
const REQUEST_BUILD_MESSAGE_FRAGMENTS = [
  'convert argument to a bytestring',
  'invalid header value',
  'has invalid value',
  'invalid header name',
  'invalid character in header',
  'contains illegal characters',
] as const;

// 【補足】既知の phase 文字列の集合。エラーオブジェクトの phase プロパティが正当な値かの検証（isNetworkFailurePhase）に使う。
// 型としてのユニオンは実行時に存在しないため、実行時チェック用に値の集合を別途持つ必要がある（Java の enum.values() 相当を手書きしている）。
const FAILURE_PHASES: Set<string> = new Set<NetworkFailurePhase>([
  'request_build',
  'dns',
  'proxy_connect',
  'connect',
  'tls',
  'request_write',
  'response_headers',
  'http_status',
  'first_byte',
  'first_event',
  'first_payload',
  'stream_idle',
  'body',
  'protocol',
  'timeout',
  'abort',
  'unknown',
]);

// 【補足】要求が相手に届く前に失敗したことが確実な段階。非冪等でも安全に再送・別経路へ切り替えできる。
const PRE_REQUEST_FAILURE_PHASES: ReadonlySet<NetworkFailurePhase> = new Set([
  'dns',
  'proxy_connect',
  'connect',
  'tls',
]);

/** Whether the failure proves the request was never committed to the peer. （その失敗が「要求が相手に一切届いていない」ことを証明するか。） */
export function isPreRequestFailurePhase(phase: NetworkFailurePhase): boolean {
  return PRE_REQUEST_FAILURE_PHASES.has(phase);
}

/**
 * Whether the phase describes a local client failure instead of a network one.
 *
 * Such failures are deterministic — every route and every retry reproduces them
 * — so they must neither trigger address failover nor be surfaced as network
 * problems. Reporting them as "unable to reach the service" sends users after
 * proxies and DNS while the real cause sits in the request the client built.
 *
 * They are deliberately not part of `PRE_REQUEST_FAILURE_PHASES`: even though no
 * bytes were sent, that set grants pre-request address failover, which would
 * only replay the same local failure against every candidate route.
 *
 * 日本語
 * その段階がネットワークの失敗ではなく、クライアント側ローカルの失敗を表すか。
 *
 * この種の失敗は決定的（どの経路・どの再試行でも再現する）なので、アドレスのフェイルオーバーを起こしてはならず、
 * ネットワーク問題として表に出してもならない。「サービスに到達できない」と報告すると、本当の原因はクライアントが
 * 組み立てた要求にあるのに、ユーザーはプロキシや DNS を調べに行ってしまう。
 *
 * 意図的に `PRE_REQUEST_FAILURE_PHASES` には含めていない: 1 バイトも送っていないとはいえ、その集合は送信前の
 * アドレスフェイルオーバーを許可するので、同じローカル失敗を全候補経路で繰り返すだけになる。
 */
export function isClientRequestFailurePhase(
  phase: NetworkFailurePhase,
): boolean {
  return phase === 'request_build';
}

// 【補足】エラーから失敗段階を判定する中心関数。判定順:
//   1. プロトコル上限エラー → 'protocol'
//   2. 呼び出し側シグナルが中断済み → reason に明示 phase があればそれ、タイムアウト理由なら 'timeout'、それ以外 'abort'
//   3. エラー（cause 連鎖を含む）に明示された phase（'unknown' 以外）
//   4. エラーコード・メッセージによる分類（readNetworkFailurePhaseFromCodesAndMessages）
//   5. TimeoutError が含まれる / 期限シグナルが中断済み → 'timeout'
//   6. 明示 phase が 'unknown' ならそのまま、AbortError 系なら 'abort'、それ以外 'unknown'
export function readNetworkFailurePhase(
  err: unknown,
  options: NetworkFailurePhaseOptions = {},
): NetworkFailurePhase {
  if (isProtocolLimitError(err)) return 'protocol';

  // The caller signal is authoritative. AbortController.abort(reason) accepts
  // any value, so a plain Error reason must not be reclassified as an unknown
  // network failure and wrapped by the retry stack.
  //
  // 日本語
  // 呼び出し側のシグナルが最も信頼できる根拠。AbortController.abort(reason) は任意の値を受け付けるので、
  // reason が素の Error であっても、それを不明なネットワーク失敗に分類し直して再試行の層で包んではならない。
  if (options.callerSignal?.aborted) {
    const reasonPhase = readExplicitNetworkFailurePhase(
      options.callerSignal.reason,
    );
    if (reasonPhase && reasonPhase !== 'unknown') return reasonPhase;
    if (isTimeoutReason(options.callerSignal.reason)) return 'timeout';
    return 'abort';
  }

  const explicitPhase = readExplicitNetworkFailurePhase(err);
  if (explicitPhase && explicitPhase !== 'unknown') {
    return explicitPhase;
  }

  const codes = collectErrorCodes(err).map((code) => code.toUpperCase());
  const messages = collectErrorMessages(err).map((message) =>
    message.toLowerCase(),
  );

  const networkPhase = readNetworkFailurePhaseFromCodesAndMessages(
    codes,
    messages,
  );
  if (networkPhase) {
    return networkPhase;
  }

  // A runtime TimeoutError without a more specific phase is a transport
  // timeout; it does not prove that no request bytes reached the peer.
  // より具体的な段階が無い実行環境の TimeoutError は転送層のタイムアウトであり、
  // 要求バイトが相手に届いていないことの証明にはならない。
  if (
    collectErrorObjects(err).some(
      (error) => (error as { name?: unknown }).name === 'TimeoutError',
    )
  ) {
    return 'timeout';
  }

  if (options.deadlineSignal?.aborted) {
    return 'timeout';
  }
  if (explicitPhase === 'unknown') {
    return 'unknown';
  }
  if (
    isAbortErrorDeep(err) ||
    codes.some((code) => ABORT_ERROR_CODES.has(code))
  ) {
    return 'abort';
  }
  return 'unknown';
}

/**
 * A TLS certificate-validation failure on a route already classified as
 * `tls`. Callers use this predicate to keep certificate errors out of
 * persistent route-health penalties and conservative cross-host fallback.
 * Same-host address failover remains safe when the request contract permits it:
 * edge routes can present different chains and no HTTP request was committed.
 *
 * 日本語
 * 既に `tls` に分類された経路での、TLS 証明書検証の失敗か。呼び出し側はこの判定を使って、証明書エラーを
 * 永続的な経路健全性のペナルティや、保守的な別ホストへのフォールバックの対象から外す。
 * 要求の契約が許すなら同一ホスト内のアドレスフェイルオーバーは引き続き安全: エッジ経路ごとに異なる証明書チェーンを
 * 提示することがあり、HTTP 要求はまだ送信されていないため。
 * 【補足】RetryValve（同一経路への即時再送）はこれが true なら再送しない。
 */
export function isTlsCertRouteFailure(
  phase: NetworkFailurePhase,
  error: unknown,
): boolean {
  return phase === 'tls' && isTlsCertificateValidationFailure(error);
}

// 【補足】エラー（cause / AggregateError.errors を辿った全オブジェクト）に phase プロパティとして明示された段階を探す。
// 例: modelStreamTimeouts.ts が作るエラーは phase='first_payload' / 'stream_idle' を持つ。
export function readExplicitNetworkFailurePhase(
  err: unknown,
): NetworkFailurePhase | undefined {
  for (const obj of collectErrorObjects(err)) {
    const phase = (obj as Record<string, unknown>)['phase'];
    if (isNetworkFailurePhase(phase)) return phase;
  }
  return undefined;
}

/**
 * Classifies a failure using only machine-readable error codes, ignoring the
 * message fallbacks used for diagnostics. Retry policy needs this for raw
 * runtime errors that reach it without a transport-provided phase — an SSE body
 * read rethrows the runtime error as-is — while free-form provider text must
 * still never turn an arbitrary error into a retry.
 *
 * 日本語
 * 機械可読なエラーコードだけで失敗を分類し、診断用のメッセージによるフォールバックは無視する。
 * 再試行ポリシーは、転送層が phase を付けずに届いた実行環境の生エラー（SSE 本文の読み取りは実行環境のエラーを
 * そのまま投げ直す）に対してこれを必要とする。一方で、プロバイダーの自由形式テキストによって任意のエラーが
 * 再試行対象になることは決してあってはならない。
 */
export function readNetworkFailurePhaseFromErrorCodes(
  err: unknown,
): NetworkFailurePhase | undefined {
  return readNetworkFailurePhaseFromCodesAndMessages(
    collectErrorCodes(err).map((code) => code.toUpperCase()),
    [],
  );
}

// 【補足】コード・メッセージから段階を判定する本体。上から順に評価するので「順序」に意味がある
// （例: 曖昧な ECONNRESET 等は connect より先に response_headers と判定し、非冪等要求の再送を防ぐ）。
function readNetworkFailurePhaseFromCodesAndMessages(
  codes: string[],
  messages: string[],
): NetworkFailurePhase | undefined {
  // Checked first: the runtime refused to build the request, so no network phase
  // applies and the failure must not fall through to `unknown`.
  // 最初に判定する: 実行環境が要求の組み立てを拒否したので、ネットワークのどの段階にも当たらず、
  // この失敗を `unknown` に落としてはならない。
  if (
    codes.some((code) => REQUEST_BUILD_ERROR_CODES.has(code)) ||
    messages.some((message) => isRequestBuildFailureMessage(message))
  ) {
    return 'request_build';
  }
  if (
    codes.some((code) => DNS_ERROR_CODES.has(code)) ||
    messages.some((message) => isDnsFailureMessage(message))
  ) {
    return 'dns';
  }
  if (codes.some((code) => TLS_ERROR_CODES.has(code))) {
    return 'tls';
  }
  if (
    codes.some((code) => PROXY_ERROR_CODES.has(code)) ||
    messages.some((message) => isProxyFailureMessage(message))
  ) {
    return 'proxy_connect';
  }
  if (
    codes.some((code) => REQUEST_WRITE_ERROR_CODES.has(code)) ||
    messages.some((message) => isRequestWriteFailureMessage(message))
  ) {
    return 'request_write';
  }
  if (
    codes.some((code) => AMBIGUOUS_POST_COMMIT_ERROR_CODES.has(code)) ||
    messages.some((message) => isPeerSocketClosedMessage(message))
  ) {
    return 'response_headers';
  }
  if (
    codes.some((code) => CONNECT_ERROR_CODES.has(code)) ||
    messages.some((message) => isConnectFailureMessage(message))
  ) {
    return 'connect';
  }
  if (
    codes.some((code) => RESPONSE_HEADERS_TIMEOUT_CODES.has(code)) ||
    messages.some((message) => isResponseHeadersTimeoutMessage(message))
  ) {
    return 'response_headers';
  }
  if (
    codes.some((code) => BODY_TIMEOUT_CODES.has(code)) ||
    messages.some((message) => isBodyTimeoutMessage(message))
  ) {
    return 'body';
  }
  if (messages.some((message) => isTlsFailureMessage(message))) {
    return 'tls';
  }
  // Node can surface a bare ETIMEDOUT for TCP connection establishment. More
  // specific timeout codes/messages above retain their concrete phases.
  // Node は TCP 接続確立のタイムアウトで素の ETIMEDOUT を出すことがある。より具体的なタイムアウトの
  // コード/メッセージは上の判定で各段階に分類済み。
  if (codes.includes('ETIMEDOUT')) {
    return 'connect';
  }
  return undefined;
}

function isTlsFailureMessage(message: string): boolean {
  return (
    message.includes('tls handshake') ||
    message.includes('ssl routines') ||
    message.includes('sslv3 alert') ||
    message.includes('wrong version number') ||
    isTlsCertificateValidationMessage(message)
  );
}

// 【補足】コード（TLS_CERTIFICATE_ERROR_CODES）またはメッセージ断片で証明書検証失敗かを判定する。
export function isTlsCertificateValidationFailure(error: unknown): boolean {
  const codes = collectErrorCodes(error).map((code) => code.toUpperCase());
  if (codes.some((code) => TLS_CERTIFICATE_ERROR_CODES.has(code))) {
    return true;
  }
  return collectErrorMessages(error).some((message) =>
    isTlsCertificateValidationMessage(message.toLowerCase()),
  );
}

const TLS_CERTIFICATE_MESSAGE_FRAGMENTS = [
  'cert_altname',
  'unable to verify the first certificate',
  'unable to get issuer certificate',
  'unable to get local issuer certificate',
  'self signed certificate',
  'self-signed certificate',
  'certificate has expired',
  'certificate is not yet valid',
  'certificate verify failed',
  'certificate verification failed',
  'certificate is not trusted',
  'certificate is untrusted',
  'certificate revoked',
  'certificate signature failure',
  "does not match certificate's altnames",
] as const;

function isTlsCertificateValidationMessage(message: string): boolean {
  return TLS_CERTIFICATE_MESSAGE_FRAGMENTS.some((fragment) =>
    message.includes(fragment),
  );
}

// 【補足】以下の is*Message 系は、小文字化済みのメッセージに既知の文言断片が含まれるかを調べる補助関数。
function isProxyFailureMessage(message: string): boolean {
  return (
    message.includes('proxy connect') ||
    message.includes('proxy tunnel') ||
    message.includes('socks5 proxy') ||
    message.includes('proxy authentication')
  );
}

function isResponseHeadersTimeoutMessage(message: string): boolean {
  return (
    message.includes('request timed out') ||
    message.includes('request timeout') ||
    message.includes('headers timeout') ||
    message.includes('headers timed out') ||
    message.includes('response headers')
  );
}

function isBodyTimeoutMessage(message: string): boolean {
  return message.includes('body timeout') || message.includes('body idle');
}

function isConnectFailureMessage(message: string): boolean {
  return (
    message.includes('connect etimedout') ||
    message.includes('connect econnrefused') ||
    message.includes('connect ehostunreach') ||
    message.includes('connect enetunreach') ||
    message.includes('connect timed out') ||
    message.includes('target connect timed out') ||
    message.includes('connection refused') ||
    message.includes('network unreachable') ||
    message.includes('host unreachable')
  );
}

function isDnsFailureMessage(message: string): boolean {
  return (
    message.includes('getaddrinfo enotfound') ||
    message.includes('getaddrinfo eai_again') ||
    message.includes('dns resolution failed')
  );
}

/**
 * Runtime-specific wordings for "the peer closed this socket". undici reports
 * `other side closed`, Bun historically reported `socket connection was closed
 * unexpectedly`, and Node reports `socket hang up`.
 *
 * 日本語
 * 「相手がこのソケットを閉じた」ことを表す実行環境ごとの文言。undici は `other side closed`、
 * Bun は以前 `socket connection was closed unexpectedly`、Node は `socket hang up` と報告する。
 */
const PEER_SOCKET_CLOSED_MESSAGE_FRAGMENTS = [
  'socket closed',
  'socket hang up',
  'other side closed',
  'socket connection was closed unexpectedly',
] as const;

/** Whether the message reports the peer dropping the socket, in any runtime. （どの実行環境であれ、メッセージが相手によるソケット切断を報告しているか。） */
export function isPeerSocketClosedMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return PEER_SOCKET_CLOSED_MESSAGE_FRAGMENTS.some((fragment) =>
    lower.includes(fragment),
  );
}

function isRequestBuildFailureMessage(message: string): boolean {
  return REQUEST_BUILD_MESSAGE_FRAGMENTS.some((fragment) =>
    message.includes(fragment),
  );
}

function isRequestWriteFailureMessage(message: string): boolean {
  return message.includes('write epipe') || message.includes('broken pipe');
}

// 【補足】型ガード: 任意の値が既知の phase 文字列なら true（呼び出し側で NetworkFailurePhase 型に絞り込まれる）。
function isNetworkFailurePhase(value: unknown): value is NetworkFailurePhase {
  return typeof value === 'string' && FAILURE_PHASES.has(value);
}

function isTimeoutReason(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const reason = value as { name?: unknown; code?: unknown };
  return reason.name === 'TimeoutError' || reason.code === 'ETIMEDOUT';
}

/** 显式网络阶段优先，其次判断深层取消错误。 （API 要求が中断（abort）によるものか。明示された phase があればそれを優先し、無ければ cause 連鎖の深い位置にある AbortError を探す。） */
export function isApiRequestAbort(error: unknown): boolean {
  const phase = readExplicitNetworkFailurePhase(error);
  return phase !== undefined ? phase === 'abort' : isAbortErrorDeep(error);
}

/** 首包超时等内部失败以 network_failure 码 abort；调用方取消不带该码。 （初回ペイロードのタイムアウトなど内部的な失敗は network_failure コード付きの reason で abort される。呼び出し側によるキャンセルはこのコードを持たない。これで「ユーザーの中断」と「内部タイムアウトによる中断」を区別する。） */
export function isNetworkFailureAbort(signal: AbortSignal): boolean {
  return (signal.reason as { code?: unknown })?.code === NETWORK_FAILURE_CODE;
}
