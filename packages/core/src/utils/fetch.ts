/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage } from './errors.js';
import { delay } from './retry.js';
import {
  detectRuntime,
  isTlsVerificationDisabled,
  loadUndici,
} from './runtimeFetchOptions.js';
import { URL } from 'node:url';
import type { Agent } from 'undici';
import { resolveNetworkTarget } from './network-policy.js';

// 【補足】このファイルの役割: 外部 URL の取得（HTTP fetch）を安全に行うための共通処理。
// - fetchWithPolicy: リダイレクトの手動処理（同一ホストのみ自動追従）、転送全体のタイムアウト、
//   受信サイズ上限、呼び出し元からの中断（AbortSignal）、一時的失敗の 1 回リトライをまとめて行う。
// - isPrivateIp / isPrivateHost: プライベート（社内・ローカル）アドレスかの判定。SSRF
//   （サーバーサイドリクエストフォージェリ）対策や https への自動アップグレード判定に使う。
// - formatFetchErrorForUser: 通信エラーをユーザー向けの説明＋トラブルシューティング案内に整形する。
// 主な呼び出し元: packages/core/src/tools/web-fetch.ts（WebFetch ツール）、
// packages/core/src/providers/model-discovery.ts、packages/core/src/qwen/subscription-session.ts、
// packages/core/src/qwen/qwenOAuth2.ts、packages/core/src/omni/download.ts。

// 【補足】プライベート／ローカルとみなす IP アドレスの正規表現（ホスト名の文字列に対して判定する）。
// 10/8, 127/8, 172.16/12, 192.168/16 などの IPv4 プライベート範囲と、IPv6 のループバック等を含む。
const PRIVATE_IP_RANGES = [
  /^10\./,
  /^127\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^192\.168\./,
  // IPv4 link-local (incl. cloud metadata endpoints) and CGNAT 100.64.0.0/10.
  // IPv4 のリンクローカル（クラウドのメタデータエンドポイント 169.254.169.254 を含む）と CGNAT の 100.64.0.0/10。
  /^169\.254\./,
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^::$/,
  // ULA fc00::/7 covers fc00: through fdff: (fd00: is the common prefix in
  // practice); link-local fe80::/10 covers fe80: through febf:.
  // ULA（ユニークローカルアドレス）fc00::/7 は fc00: から fdff: まで（実際には fd00: が一般的なプレフィックス）。
  // リンクローカル fe80::/10 は fe80: から febf: まで。
  /^f[cd][0-9a-f]{2}:/i,
  /^fe[89ab][0-9a-f]:/i,
];

// 【補足】TLS 証明書の検証失敗を示すエラーコード。ユーザー向けの TLS 関連ヒント表示の判定に使う。
const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// 【補足】ネットワーク到達性のトラブルシューティング案内（プロキシ設定など）を表示すべきエラーコード。
const FETCH_TROUBLESHOOTING_ERROR_CODES = new Set([
  ...TLS_ERROR_CODES,
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

// 【補足】このモジュールが投げる通信エラー。code に ECONNRESET / ETIMEDOUT / EMSGSIZE などの分類コードを持ち、
// リトライ判定や https→http フォールバック判定に使われる。`public code?: string` はパラメータプロパティ
// （フィールド宣言と代入を兼ねる）。
export class FetchError extends Error {
  constructor(
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

// Errors indicating the connection/TLS handshake itself failed — the class
// where falling back from an opportunistic https upgrade to the originally
// requested http URL is reasonable (e.g. an intranet FQDN that resolves to
// a private address and only serves plain http).
//
// Every member is an https→http downgrade trigger (tools/web-fetch.ts), so
// fetch.test.ts pins this set's exact membership in both directions. Note the
// ...TLS_ERROR_CODES spread is a shared-source coupling: TLS_ERROR_CODES also
// drives the user-facing TLS hint in shouldShowTlsHint, so adding a code there
// for hint purposes alone would silently widen the downgrade trigger.
//
// 日本語
// 接続や TLS ハンドシェイク自体が失敗したことを示すエラー。この種類の失敗に限り、日和見的な
// https へのアップグレードから、元々要求された http の URL へフォールバックするのが妥当である
// （例: プライベートアドレスに解決され、平文の http しか提供しないイントラネットの FQDN）。
//
// どのメンバーも https→http のダウングレードのきっかけ（tools/web-fetch.ts）になるため、
// fetch.test.ts でこの集合のメンバーを過不足なく固定している。なお ...TLS_ERROR_CODES の展開は
// 共有元による結合である点に注意: TLS_ERROR_CODES は shouldShowTlsHint でのユーザー向け TLS ヒントにも
// 使われているので、ヒント目的だけでそこにコードを追加すると、ダウングレードのきっかけも黙って広がってしまう。
/** @internal Exported for the membership pin in fetch.test.ts only. （fetch.test.ts でメンバーを固定するためだけに export している。） */
export const CONNECTION_LEVEL_ERROR_CODES: ReadonlySet<string> = new Set([
  ...TLS_ERROR_CODES,
  'ECONNREFUSED',
  'EPROTO',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  // Servers that don't speak TLS on 443 often reset during the handshake
  // rather than refusing the connection. Safe to include: the http fallback
  // only ever fires for URLs the caller requested as http.
  // 443 番ポートで TLS を話さないサーバーは、接続を拒否するのではなくハンドシェイク中にリセットすることが多い。
  // http へのフォールバックは呼び出し元が http として要求した URL に対してしか起きないので、含めても安全。
  'ECONNRESET',
  'UND_ERR_SOCKET',
  // Filtered port 443 (silent drop): undici's own bounded connect timeout.
  // Deliberately NOT the full-budget ETIMEDOUT — that can fire mid-body on
  // a healthy https server, and a fallback there would double a worst-case
  // 60s wait for an ambiguous gain.
  // 443 番ポートがフィルタされている（黙って破棄される）場合: undici 自身の上限付き接続タイムアウト。
  // 予算全体の ETIMEDOUT は意図的に含めない。それは正常な https サーバーで本文受信の途中にも
  // 発生しうるので、そこでフォールバックすると、得るものが曖昧なのに最悪 60 秒の待ちが倍になる。
  'UND_ERR_CONNECT_TIMEOUT',
  // Port 443 unreachable at the network layer (ICMP host/net unreachable) —
  // the routing-level sibling of ECONNREFUSED, same fallback rationale.
  // ネットワーク層で 443 番ポートに到達できない（ICMP のホスト／ネットワーク到達不能）場合。
  // ECONNREFUSED のルーティング層版で、フォールバックの理由も同じ。
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

// 【補足】エラーが接続レベルの失敗（https→http フォールバックの対象）かどうか。
// packages/core/src/tools/web-fetch.ts で使われる【推測】。
export function isConnectionLevelError(error: unknown): boolean {
  return (
    error instanceof FetchError &&
    error.code !== undefined &&
    CONNECTION_LEVEL_ERROR_CODES.has(error.code)
  );
}

// IPv4-mapped IPv6 (::ffff:a.b.c.d) — the URL API may normalize the tail to
// hex groups (::ffff:7f00:1), so translate back to dotted form for the IPv4
// range checks.
//
// 日本語
// IPv4 射影 IPv6 アドレス（::ffff:a.b.c.d）。URL API は末尾を 16 進のグループ（::ffff:7f00:1）に
// 正規化することがあるので、IPv4 範囲の判定用にドット区切り形式へ変換し直す。
// 【補足】例: "::ffff:7f00:1" → "127.0.0.1"。これをしないと IPv6 表記で 127.0.0.1 を指定して判定をすり抜けられる。
function mappedIpv4(hostname: string): string | undefined {
  const match = /^::ffff:(.+)$/i.exec(hostname);
  if (!match) return undefined;
  const tail = match[1]!;
  if (tail.includes('.')) return tail;
  const groups = tail.split(':');
  if (groups.length !== 2) return undefined;
  const hi = Number.parseInt(groups[0]!, 16);
  const lo = Number.parseInt(groups[1]!, 16);
  if (Number.isNaN(hi) || Number.isNaN(lo)) return undefined;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Classify a bare IP address (not a URL) against the private ranges.
 *
 * Hostname *text* only — a public-looking name whose A record points at a
 * private address is not caught here. Callers that hand fetched bytes to a
 * third party must resolve and pin the connection instead; see
 * `resolveNetworkTarget` in extension/network-policy.ts.
 *
 * 日本語
 * 素の IP アドレス（URL ではない）をプライベート範囲に照らして分類する。
 *
 * 判定対象はホスト名の「文字列」だけである。公開アドレスに見える名前の A レコードがプライベート
 * アドレスを指している場合はここでは検出できない。取得したバイト列を第三者に渡す呼び出し元は、
 * 代わりに名前解決して接続先を固定（pin）しなければならない。extension/network-policy.ts の
 * `resolveNetworkTarget` を参照。
 * 【補足】extension/network-policy.ts は再 export で、実体は utils/network-policy.ts にある
 * （このファイルも ./network-policy.js から import している）。
 */
function isPrivateAddress(address: string): boolean {
  // The URL API brackets IPv6 hostnames ([::1]); strip them so the IPv6
  // ranges above can actually match.
  // URL API は IPv6 のホスト名を角括弧で囲む（[::1]）ので、上の IPv6 範囲に実際に一致するよう括弧を取り除く。
  const bare = address.replace(/^\[|\]$/g, '');
  const target = mappedIpv4(bare) ?? bare;
  return PRIVATE_IP_RANGES.some((range) => range.test(target));
}

// 【補足】URL のホスト名がプライベート IP なら true。URL として解析できなければ false。
export function isPrivateIp(url: string): boolean {
  try {
    return isPrivateAddress(new URL(url).hostname);
  } catch (_e) {
    return false;
  }
}

// Suffixes conventionally used for non-public hostnames. Getting this wrong
// only affects callers' https upgrades (an internal http host wrongly
// upgraded would fail to connect), so err on the side of matching more.
// 慣習的に非公開のホスト名に使われるサフィックス。ここで判定を誤っても影響するのは呼び出し元の
// https アップグレードだけ（内部の http ホストを誤ってアップグレードすると接続に失敗する）なので、
// 多めに一致させる側に倒している。
const INTERNAL_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.home.arpa'];

/** Generalizes isPrivateIp to hostnames that are never publicly routable. （isPrivateIp を、公開ルーティングされることのないホスト名にまで一般化したもの。） */
export function isPrivateHost(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname === 'host.docker.internal' ||
      // Single-label hostnames (intranet, ci, printserver) are never public.
      // IPv6 literals are bracketed and dot-free but CAN be public — they
      // are classified by isPrivateIp below, not by this heuristic.
      // 単一ラベルのホスト名（intranet, ci, printserver）は決して公開されない。
      // IPv6 リテラルは角括弧付きでドットを含まないが公開アドレスの場合もあるので、
      // この経験則ではなく下の isPrivateIp で分類する。
      (!hostname.includes('.') && !hostname.startsWith('[')) ||
      INTERNAL_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
      isPrivateIp(url)
    );
  } catch {
    return false;
  }
}

// 【補足】リダイレクトとして扱う HTTP ステータス。
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A redirect is followed silently only when it stays on the same host
 * (allowing a leading "www." to be added or removed), same protocol and
 * port, and carries no credentials. Anything else is surfaced to the
 * caller: WebFetch permission rules are domain-scoped, so silently
 * following a cross-host redirect would fetch from a domain the user
 * never approved.
 *
 * 日本語
 * リダイレクトを黙って追従するのは、同一ホスト（先頭の "www." の付け外しは許容）、同一プロトコル・
 * 同一ポートで、認証情報（user:pass@）を含まない場合に限る。それ以外は呼び出し元に知らせる。
 * WebFetch の許可ルールはドメイン単位なので、別ホストへのリダイレクトを黙って追従すると、
 * ユーザーが承認していないドメインから取得してしまうことになる。
 */
export function isPermittedRedirect(
  originalUrl: string,
  redirectUrl: string,
): boolean {
  try {
    const original = new URL(originalUrl);
    const redirect = new URL(redirectUrl);
    if (redirect.protocol !== original.protocol) return false;
    if (redirect.port !== original.port) return false;
    if (redirect.username || redirect.password) return false;
    const stripWww = (hostname: string) => hostname.replace(/^www\./, '');
    return stripWww(original.hostname) === stripWww(redirect.hostname);
  } catch {
    return false;
  }
}

// 【補足】fetchWithPolicy のオプション。
export interface FetchPolicyOptions {
  /** HTTPS with public DNS addresses pinned to each connection. （各接続で公開 DNS アドレスに固定（pin）した HTTPS を使う。） */
  networkPolicy?: 'public';
  /** Budget for the entire transfer — headers AND body. （転送全体（ヘッダーと本文の両方）の時間予算（ミリ秒）。） */
  timeoutMs: number;
  /** Reject responses larger than this, before or during body read. （これより大きいレスポンスは、本文の読み込み前または途中で拒否する。） */
  maxBytes: number;
  /** Same-host redirect hops to follow before erroring. （エラーにするまでに追従する同一ホストへのリダイレクト回数。） */
  maxRedirects: number;
  /** Disable browser-style transient retries for API requests. （API リクエスト向けに、ブラウザ風の一時的失敗のリトライを無効化する（false 指定時）。） */
  retryTransient?: boolean;
  /** Read bounded JSON error bodies for API callers that display business errors. （業務エラーを表示する API 呼び出し元向けに、上限付きでエラー応答の本文を読む。） */
  readErrorBody?: boolean;
  headers?: Record<string, string>;
  /** Caller cancellation (e.g. the tool's abort signal). （呼び出し元からのキャンセル（例: ツールの中断シグナル）。） */
  signal?: AbortSignal;
}

// 【補足】通常のレスポンス結果（kind: 'response'）。本文は Buffer として全体を読み込んだもの。
export interface FetchPolicyResponse {
  kind: 'response';
  status: number;
  statusText: string;
  contentType: string;
  /** Content-Disposition header, if any — carries the server's filename. （Content-Disposition ヘッダー（あれば）。サーバー側のファイル名を含む。） */
  contentDisposition: string;
  retryAfter?: string;
  body: Buffer;
  /** URL after any followed same-host redirects. （同一ホストのリダイレクトを追従した後の URL。） */
  finalUrl: string;
}

// 【補足】別ホストへのリダイレクトを検出した結果。追従せずに呼び出し元へ返し、ユーザーの承認などを任せる。
// FetchPolicyResult はこの 2 つの判別可能なユニオン型で、呼び出し側は `result.kind` で分岐する。
export interface FetchPolicyRedirect {
  kind: 'cross-host-redirect';
  originalUrl: string;
  redirectUrl: string;
  status: number;
}

export type FetchPolicyResult = FetchPolicyResponse | FetchPolicyRedirect;

// One retry, narrow triggers: transient blocks/rate limits and connection
// resets. Not 404s (deterministic), not timeouts (budget already spent).
// リトライは 1 回だけで、きっかけも限定する: 一時的なブロック／レート制限と接続リセット。
// 404（決定的に失敗する）やタイムアウト（予算をすでに使い切っている）はリトライしない。
const RETRYABLE_STATUSES = new Set([403, 429]);
// UND_ERR_SOCKET is undici's representation of a peer-closed/reset socket —
// the same class as ECONNRESET (see stream-transport-retry.ts).
// UND_ERR_SOCKET は、相手側が閉じた／リセットしたソケットを表す undici の表現で、
// ECONNRESET と同じ種類である（stream-transport-retry.ts を参照）。
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
]);
const RETRY_DELAY_MS = 500;

/**
 * Fetch with manual redirect handling, a full-transfer timeout, a byte cap
 * enforced while streaming, caller-abort wiring, and a single retry on
 * transient failures (403/429 statuses, connection resets). Uses the global
 * fetch so the process-wide proxy dispatcher (setGlobalDispatcher) applies
 * unless a public-only request supplies its own pinned, TLS-verified agent.
 * The timeout budget spans both attempts.
 *
 * 日本語
 * 手動のリダイレクト処理、転送全体のタイムアウト、ストリーミング中に適用するバイト数上限、
 * 呼び出し元の中断の連携、一時的な失敗（403/429 ステータス、接続リセット）に対する 1 回のリトライを
 * 備えた fetch。グローバルな fetch を使うので、プロセス全体のプロキシ用ディスパッチャー
 * （setGlobalDispatcher）が適用される。ただし公開ネットワーク限定のリクエストは、接続先を固定し
 * TLS 検証を行う独自のエージェントを使う。タイムアウトの予算は 2 回の試行全体にまたがる。
 *
 * 【補足】AbortSignal.timeout で時間切れシグナルを作り、AbortSignal.any で呼び出し元のシグナルと合成する。
 * どちらかが中断されると fetch もリトライ待ち（delay）も中断される。
 */
export async function fetchWithPolicy(
  url: string,
  options: FetchPolicyOptions,
): Promise<FetchPolicyResult> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  // Maps an abort observed during the retry window to the caller's
  // cancellation or the timeout error; undefined when not aborted.
  // リトライ待ちの間に検出した中断を、呼び出し元のキャンセルまたはタイムアウトのエラーに対応付ける。
  // 中断されていなければ undefined。
  const abortError = (): Error | undefined => {
    if (options.signal?.aborted) {
      return options.signal.reason instanceof Error
        ? options.signal.reason
        : new FetchError('Request aborted', 'ABORT_ERR');
    }
    if (timeoutSignal.aborted) {
      return new FetchError(
        `Request timed out after ${options.timeoutMs}ms`,
        'ETIMEDOUT',
      );
    }
    return undefined;
  };

  let first: FetchPolicyResult;
  try {
    first = await fetchPolicyAttempt(url, options, signal, timeoutSignal);
  } catch (error) {
    if (
      options.retryTransient !== false &&
      error instanceof FetchError &&
      error.code !== undefined &&
      RETRYABLE_ERROR_CODES.has(error.code) &&
      !signal.aborted
    ) {
      try {
        await delay(RETRY_DELAY_MS, signal);
      } catch {
        throw abortError() ?? error;
      }
      return fetchPolicyAttempt(url, options, signal, timeoutSignal);
    }
    throw error;
  }

  if (
    options.retryTransient !== false &&
    first.kind === 'response' &&
    RETRYABLE_STATUSES.has(first.status) &&
    !signal.aborted
  ) {
    try {
      await delay(RETRY_DELAY_MS, signal);
      return await fetchPolicyAttempt(url, options, signal, timeoutSignal);
    } catch {
      // Cancellation/timeout must win over "return the original response" —
      // the tool must report the abort, not a stale 403.
      // キャンセル／タイムアウトは「元のレスポンスを返す」より優先しなければならない。
      // ツールは古い 403 ではなく中断を報告すべきである。
      const aborted = abortError();
      if (aborted) throw aborted;
      // The retry failed outright — the original response is still the most
      // informative outcome we have.
      // リトライ自体が失敗した場合は、元のレスポンスが手元で最も情報量の多い結果である。
      return first;
    }
  }
  return first;
}

// 【補足】1 回分の取得試行。リダイレクトは maxRedirects 回まで手動でたどる。
// 1. networkPolicy が 'public' なら、DNS を解決して公開アドレスに固定した undici の Agent を作り、それで接続する
//    （DNS リバインディングなどでプライベートアドレスへ誘導されるのを防ぐ）。
// 2. リダイレクト応答なら Location を解決し、同一ホストなら次のホップへ、別ホストなら cross-host-redirect を返す。
// 3. 失敗ステータスで readErrorBody でなければ本文を読まずに返す。
// 4. Content-Length と、ストリーミング中の累計バイト数の両方で maxBytes を検査しながら本文を読む。
// finally で毎回 dispatcher（Agent）を閉じ、接続を残さない。
async function fetchPolicyAttempt(
  url: string,
  options: FetchPolicyOptions,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
): Promise<FetchPolicyResult> {
  const wrapAbort = (error: unknown): never => {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new FetchError('Request aborted', 'ABORT_ERR');
    }
    if (timeoutSignal.aborted) {
      throw new FetchError(
        `Request timed out after ${options.timeoutMs}ms`,
        'ETIMEDOUT',
      );
    }
    if (error instanceof FetchError) throw error;
    const code =
      getErrorCode(error) ??
      (error instanceof Error
        ? getErrorCode((error as Error & { cause?: unknown }).cause)
        : undefined);
    throw new FetchError(
      getErrorMessage(error),
      // A multi-address connect failure arrives as an AggregateError whose
      // top-level code is only the FIRST attempt's, so a whitelisted attempt
      // masked by a non-whitelisted one (e.g. ETIMEDOUT) must still classify
      // as connection-level — otherwise the https→http fallback depends on
      // address-attempt order (issue #12720).
      //
      // 日本語
      // 複数アドレスへの接続失敗は AggregateError として届き、そのトップレベルの code は「最初の」試行の
      // ものだけである。そのため、許可リストにある試行が許可リスト外の試行（例: ETIMEDOUT）に隠れていても
      // 接続レベルとして分類しなければならない。そうしないと https→http のフォールバックがアドレスの
      // 試行順序に依存してしまう（issue #12720）。
      findConnectionLevelCode(error) ?? code,
    );
  };

  let currentUrl = url;
  for (let hop = 0; hop <= options.maxRedirects; hop++) {
    let dispatcher: Agent | undefined;
    try {
      let request = fetch;
      if (options.networkPolicy === 'public') {
        if (detectRuntime() !== 'node')
          throw new FetchError(
            'Public network requests require Node.js for DNS-pinned connections.',
          );
        const target = await resolveNetworkTarget(currentUrl, 'public', signal);
        const undici = await loadUndici();
        dispatcher = new undici.Agent({
          connect: { lookup: target.lookup, rejectUnauthorized: true },
        });
        request = undici.fetch as unknown as typeof fetch;
      }
      let response: Response;
      try {
        const init: RequestInit & { dispatcher?: Agent } = {
          signal,
          headers: options.headers,
          redirect: 'manual',
          ...(dispatcher ? { dispatcher } : {}),
        };
        response = await request(currentUrl, init);
      } catch (error) {
        return wrapAbort(error);
      }

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new FetchError('Redirect response missing Location header');
        }
        let redirectUrl: string;
        try {
          redirectUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new FetchError(
            `Redirect response has a malformed Location header: ${location}`,
          );
        }
        if (!isPermittedRedirect(currentUrl, redirectUrl)) {
          return {
            kind: 'cross-host-redirect',
            originalUrl: currentUrl,
            redirectUrl,
            status: response.status,
          };
        }
        currentUrl = redirectUrl;
        continue;
      }

      const failed = response.status < 200 || response.status >= 300;
      const responseInfo = {
        kind: 'response' as const,
        status: response.status,
        statusText: response.statusText,
        contentType: response.headers.get('content-type') ?? '',
        contentDisposition: response.headers.get('content-disposition') ?? '',
        ...(response.headers.get('retry-after')
          ? { retryAfter: response.headers.get('retry-after')! }
          : {}),
        finalUrl: currentUrl,
      };
      // Web page callers only use status; avoid buffering slow or oversized error pages.
      // Web ページ取得の呼び出し元はステータスしか使わないので、遅い・巨大なエラーページをバッファしない。
      if (failed && !options.readErrorBody) {
        await response.body?.cancel().catch(() => {});
        return { ...responseInfo, body: Buffer.alloc(0) };
      }

      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        await response.body?.cancel().catch(() => {});
        if (failed) return { ...responseInfo, body: Buffer.alloc(0) };
        throw new FetchError(
          `Response too large: ${contentLength} bytes exceeds the ${options.maxBytes}-byte limit`,
          'EMSGSIZE',
        );
      }

      // Chunks are retained as-is (undici yields a fresh Uint8Array per read);
      // Buffer.concat below performs the single necessary copy.
      // チャンクはそのまま保持する（undici は読み込みごとに新しい Uint8Array を返す）。
      // 必要なコピーは下の Buffer.concat での 1 回だけ。
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > options.maxBytes) {
              throw new FetchError(
                `Response too large: exceeded the ${options.maxBytes}-byte limit while streaming`,
                'EMSGSIZE',
              );
            }
            chunks.push(value);
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          if (failed && !options.signal?.aborted)
            return { ...responseInfo, body: Buffer.alloc(0) };
          if (error instanceof FetchError) throw error;
          return wrapAbort(error);
        } finally {
          reader.releaseLock();
        }
      }

      return { ...responseInfo, body: Buffer.concat(chunks, total) };
    } finally {
      await dispatcher?.close();
    }
  }
  throw new FetchError(
    `Too many redirects (exceeded ${options.maxRedirects})`,
    'EMAXREDIRECTS',
  );
}

// 【補足】エラーオブジェクトの文字列の code プロパティを取り出す（なければ undefined）。
function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  if (
    'code' in error &&
    typeof (error as Record<string, unknown>)['code'] === 'string'
  ) {
    return (error as Record<string, string>)['code'];
  }

  return undefined;
}

/**
 * Any-attempt-match classification for multi-address connect failures
 * (issue #12720): Node surfaces an exhausted dual-stack connect as an
 * AggregateError whose top-level `code` reflects only the FIRST attempted
 * address (lib/internal/errors.js NodeAggregateError), so reading a single
 * code makes the https→http fallback attempt-order dependent. If ANY
 * attempt's code is connection-level, the failure is connection-level;
 * per-attempt exemptions (e.g. ETIMEDOUT) hold simply by staying out of
 * CONNECTION_LEVEL_ERROR_CODES.
 *
 * Traversal mirrors describeCodedCause (utils/errors.ts): unwrap
 * AggregateError.errors[] and nested `.cause` chains — undici wraps each
 * attempt in its own `TypeError: fetch failed` — with a depth cap and a
 * visited set. A plain single-error chain resolves to the same code as
 * before (its own code when whitelisted, otherwise undefined here and the
 * caller keeps the first-derived code).
 *
 * 日本語
 * 複数アドレスへの接続失敗に対する「いずれかの試行が一致すれば」方式の分類（issue #12720）。
 * Node はデュアルスタック接続を試し尽くした失敗を AggregateError として返し、そのトップレベルの
 * `code` は最初に試したアドレスのものだけを反映する（lib/internal/errors.js の NodeAggregateError）。
 * そのため単一のコードだけを読むと、https→http のフォールバックが試行順序に依存してしまう。
 * いずれかの試行のコードが接続レベルなら、その失敗は接続レベルとみなす。試行ごとの除外
 * （例: ETIMEDOUT）は、CONNECTION_LEVEL_ERROR_CODES に含めないことでそのまま成り立つ。
 *
 * 走査は describeCodedCause（utils/errors.ts）と同じ方式: AggregateError.errors[] と入れ子の
 * `.cause` チェーンを展開する（undici は各試行をそれぞれ `TypeError: fetch failed` で包む）。
 * 深さの上限と訪問済み集合を持つ。単純な単一エラーのチェーンは従来と同じコードに解決される
 * （許可リストにあれば自身のコード、なければここでは undefined となり、呼び出し元は最初に導いたコードを使う）。
 */
function findConnectionLevelCode(
  error: unknown,
  depth = 0,
  visited = new Set<object>(),
): string | undefined {
  if (
    error == null ||
    depth >= 8 ||
    typeof error !== 'object' ||
    visited.has(error)
  ) {
    return undefined;
  }
  visited.add(error);

  const code = getErrorCode(error);
  if (code !== undefined && CONNECTION_LEVEL_ERROR_CODES.has(code)) {
    return code;
  }

  if (error instanceof AggregateError && Array.isArray(error.errors)) {
    for (const attempt of error.errors) {
      const found = findConnectionLevelCode(attempt, depth + 1, visited);
      if (found !== undefined) return found;
    }
  }

  return findConnectionLevelCode(
    (error as { cause?: unknown }).cause,
    depth + 1,
    visited,
  );
}

// 【補足】任意の値からメッセージ文字列を取り出す（文字列・数値などのプリミティブ、Error、message を持つオブジェクト）。
function formatUnknownErrorMessage(error: unknown): string | undefined {
  if (typeof error === 'string') {
    return error;
  }

  if (
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    typeof error === 'bigint'
  ) {
    return String(error);
  }

  if (error instanceof Error) {
    return error.message;
  }

  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const message = (error as Record<string, unknown>)['message'];
  if (typeof message === 'string') {
    return message;
  }

  return undefined;
}

// 【補足】Error の cause を "CODE: message" 形式で説明する（cause がなければ undefined）。
function formatErrorCause(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const cause = (error as Error & { cause?: unknown }).cause;
  if (!cause) {
    return undefined;
  }

  const causeCode = getErrorCode(cause);
  const causeMessage = formatUnknownErrorMessage(cause);

  if (!causeCode && !causeMessage) {
    return undefined;
  }

  if (causeCode && causeMessage && !causeMessage.includes(causeCode)) {
    return `${causeCode}: ${causeMessage}`;
  }

  return causeMessage ?? causeCode;
}

// 【補足】通信エラーをユーザー向けの文字列にする。"fetch failed" やネットワーク系のエラーコードなら
// 「Troubleshooting:」以下にプロキシ設定の案内を、TLS 証明書エラーなら NODE_EXTRA_CA_CERTS や
// --insecure の案内（すでに TLS 検証が無効なら「証明書の問題ではなさそう」という案内）を付け加える。
// 呼び出し元: packages/core/src/qwen/qwenOAuth2.ts など。
// 【推測】getErrorMessage もすでに "(cause: ...)" を付けることがあるため、cause の説明が二重に表示される場合がありうる。
export function formatFetchErrorForUser(
  error: unknown,
  options: { url?: string } = {},
): string {
  const errorMessage = getErrorMessage(error);

  const code =
    error instanceof Error
      ? (getErrorCode((error as Error & { cause?: unknown }).cause) ??
        getErrorCode(error))
      : getErrorCode(error);

  const cause = formatErrorCause(error);
  const fullErrorMessage = [
    errorMessage,
    cause ? `(cause: ${cause})` : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  const shouldShowFetchHints =
    errorMessage.toLowerCase().includes('fetch failed') ||
    (code != null && FETCH_TROUBLESHOOTING_ERROR_CODES.has(code));

  const shouldShowTlsHint = code != null && TLS_ERROR_CODES.has(code);

  if (!shouldShowFetchHints) {
    return fullErrorMessage;
  }

  const hintLines = [
    '',
    'Troubleshooting:',
    ...(options.url
      ? [`- Confirm you can reach ${options.url} from this machine.`]
      : []),
    '- If you are behind a proxy, pass `--proxy <url>` (or set `proxy` in settings).',
    ...(shouldShowTlsHint
      ? isTlsVerificationDisabled()
        ? [
            '- TLS verification is already disabled (`--insecure` / `QWEN_TLS_INSECURE`), so this is likely a network or protocol issue rather than a certificate trust problem.',
          ]
        : [
            '- If your network uses a corporate TLS inspection CA, set `NODE_EXTRA_CA_CERTS` to your CA bundle.',
            '- For a trusted self-signed endpoint, pass `--insecure` (or set `QWEN_TLS_INSECURE=1`) to skip certificate verification.',
          ]
      : []),
  ];

  return `${fullErrorMessage}${hintLines.join('\n')}`;
}
