/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import tls from 'node:tls';

// 【補足】このファイルの役割: npm に公開済みの「トランスクリプト（会話記録）レンダラー」の
// JS/CSS ファイルを、統合テストのために安全に取得するローダー。
// 取得の優先順位:
//   1. ローカルキャッシュ（~/.cache/qwen-code/published-renderer-cache/<version> など）。
//   2. CDN（unpkg.com など、spec.url）から各ファイルを並列取得。
//   3. npm レジストリから .tgz（tarball）を取得し、tar コマンドで目的のファイルを取り出す
//      （npm_config_registry 等のミラーを先に、最後に registry.npmjs.org）。
// どの経路でも、サイズと SHA-384 の完全性ハッシュ（integrity、SRI 形式 "sha384-..."）を検証し、
// 改ざん・破損したファイルは使わない。社内ネットワーク等のために HTTP(S)_PROXY / NO_PROXY を
// 自前で解釈し、HTTPS は CONNECT トンネル経由で接続する（Node 標準の http/https は環境変数の
// プロキシを自動では使わないため）。
// 主な利用元: integration-tests/chat-transcript-document.test.ts の loadPublishedRendererAssets()。
// 単体テスト: scripts/tests/published-renderer-assets.test.ts。

// 【補足】既定値: npm 公式レジストリの URL、各経路のタイムアウト（ミリ秒）、リダイレクト上限、
// リダイレクトとして扱う HTTP ステータス。
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_CDN_TIMEOUT_MS = 15_000;
const DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS = 60_000;
const DEFAULT_PRIMARY_REGISTRY_TIMEOUT_MS = 180_000;
const DEFAULT_FALLBACK_REGISTRY_TIMEOUT_MS = 150_000;
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

// 【補足】取得したい 1 ファイル分の仕様。file はパッケージ内のファイル名、url は CDN 上の URL、
// integrity は期待する SRI ハッシュ（"sha384-<base64>"）、bytes は期待するファイルサイズ。
// `readonly` はプロパティを再代入不可にする（Java の final フィールドに近い）。
export interface PublishedRendererAssetSpec {
  readonly file: string;
  readonly url: string;
  readonly integrity: string;
  readonly bytes: number;
}

export interface FetchBufferWithEnvProxyOptions {
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  readonly tlsOptions?: tls.ConnectionOptions;
}

// 【補足】loadPublishedRendererAssets のオプション。
// cacheDir: undefined なら既定のキャッシュ場所、null ならキャッシュを使わない、文字列ならその場所。
// fetchBytes / extractFromTarball: 通信や tar 展開を差し替えるための注入口（単体テストでモックに使う）。
export interface LoadPublishedRendererAssetsOptions {
  readonly packageName: string;
  readonly version: string;
  readonly assets: readonly PublishedRendererAssetSpec[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cacheDir?: string | null;
  readonly cdnTimeoutMs?: number;
  readonly mirrorRegistryTimeoutMs?: number;
  readonly registryTimeoutMs?: number;
  readonly maxRedirects?: number;
  readonly tlsOptions?: tls.ConnectionOptions;
  readonly fetchBytes?: (
    url: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<Buffer>;
  readonly extractFromTarball?: (
    tarball: Buffer,
    file: string,
    maxBytes: number,
  ) => Buffer;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

// 【補足】ホスト名を比較用に正規化する: 小文字化、IPv6 の角括弧除去、末尾のドット除去
// （"example.com." は "example.com" と同じ）。IPv6 は URL クラスに通して省略表記などを統一する。
function normalizeHostForComparison(rawHost: string): string {
  const unbracketed = stripIpv6Brackets(rawHost.trim().toLowerCase()).replace(
    /\.+$/,
    '',
  );
  if (isIP(unbracketed) === 6) {
    try {
      return stripIpv6Brackets(new URL(`http://[${unbracketed}]`).hostname);
    } catch {
      return unbracketed;
    }
  }
  return unbracketed;
}

function readNoProxy(env: NodeJS.ProcessEnv): string {
  const lower = env['no_proxy']?.trim();
  if (lower) return lower;
  return env['NO_PROXY']?.trim() ?? '';
}

// 【補足】NO_PROXY（または no_proxy。小文字を優先）の設定に基づき、接続先 URL がプロキシを
// 経由すべきでないかを判定する。カンマ区切りの各エントリについて:
//   - '*' なら常にバイパス。
//   - "[IPv6]:port"、"host:port"、"host"、裸の IPv6（"::1"）の形式を解釈する。
//   - ポート指定があれば、接続先ポートと一致する場合だけ対象。
//   - IP アドレス同士は完全一致のみ。ホスト名は完全一致か、サブドメイン一致
//     （エントリ "example.com" は "api.example.com" にも一致。先頭のドットは無視）。
// 例: NO_PROXY="localhost,.internal:8080" なら http://a.internal:8080 はバイパス、:80 は対象外。
export function shouldBypassProxy(
  targetUrl: URL,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawNoProxy = readNoProxy(env);
  if (!rawNoProxy) return false;

  const targetHost = normalizeHostForComparison(targetUrl.hostname);
  const targetPort =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  const targetIsIp = isIP(targetHost) !== 0;

  for (const rawEntry of rawNoProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;

    let entryHost = '';
    let entryPort = '';
    if (entry.startsWith('[')) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
      if (!match) continue;
      entryHost = match[1]!;
      entryPort = match[2] ?? '';
    } else {
      const firstColon = entry.indexOf(':');
      const lastColon = entry.lastIndexOf(':');
      if (firstColon === -1) {
        entryHost = entry;
      } else if (firstColon === lastColon) {
        entryHost = entry.slice(0, firstColon);
        const portCandidate = entry.slice(firstColon + 1);
        if (portCandidate && !/^\d+$/.test(portCandidate)) continue;
        entryPort = portCandidate;
      } else {
        // Bare IPv6 literal without port (e.g. `::1`).
        // ポート無しの裸の IPv6 アドレス（例: `::1`）。コロンが複数あるのでポート区切りとはみなさない。
        entryHost = entry;
      }
    }

    if (entryPort && entryPort !== targetPort) continue;

    const normalizedEntryHost = normalizeHostForComparison(
      entryHost.replace(/^\.+/, ''),
    );
    if (!normalizedEntryHost) continue;

    if (targetIsIp || isIP(normalizedEntryHost) !== 0) {
      if (targetHost === normalizedEntryHost) return true;
      continue;
    }

    if (
      targetHost === normalizedEntryHost ||
      targetHost.endsWith(`.${normalizedEntryHost}`)
    ) {
      return true;
    }
  }

  return false;
}

// 【補足】プロキシ環境変数の値を URL として解析する。スキーム省略時（"proxy:3128"）は http:// を補う。
// http/https 以外や不正な値は undefined（＝そのプロキシ設定は無視）。
function parseHttpProxyUrl(raw: string | undefined): URL | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    ) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// 【補足】接続先に使うプロキシ URL を決める。NO_PROXY に該当すれば undefined（直接接続）。
// https の接続先なら https_proxy → HTTPS_PROXY → all_proxy → ALL_PROXY、http なら http_proxy 系の順に
// 探し、最初に有効なものを使う（小文字の変数を優先するのは curl などの慣習に合わせたもの【推測】）。
export function resolveProxyUrlForTarget(
  targetUrl: URL,
  env: NodeJS.ProcessEnv,
): URL | undefined {
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return undefined;
  }
  if (shouldBypassProxy(targetUrl, env)) return undefined;

  const candidates =
    targetUrl.protocol === 'https:'
      ? [
          env['https_proxy'],
          env['HTTPS_PROXY'],
          env['all_proxy'],
          env['ALL_PROXY'],
        ]
      : [
          env['http_proxy'],
          env['HTTP_PROXY'],
          env['all_proxy'],
          env['ALL_PROXY'],
        ];

  for (const raw of candidates) {
    const parsed = parseHttpProxyUrl(raw);
    if (parsed) return parsed;
  }
  return undefined;
}

// 【補足】プロキシ URL に埋め込まれたユーザー名・パスワード（http://user:pass@proxy）から、
// Proxy-Authorization ヘッダー用の Basic 認証文字列を作る。URL エンコードされていれば復号する。
function formatProxyAuthorization(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const decodePart = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const credentials = `${decodePart(proxyUrl.username)}:${decodePart(proxyUrl.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

function formatConnectAuthority(targetUrl: URL): string {
  const port =
    targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  return `${targetUrl.hostname}:${port}`;
}

// 【補足】HTTP リクエスト 1 回分（リダイレクトを追わない）の結果。リダイレクトや非 2xx の場合、
// body は空で、location にリダイレクト先が入る。
interface SingleHopResult {
  readonly statusCode: number;
  readonly location?: string;
  readonly body: Buffer;
}

function normalizeLocationHeader(
  header: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(header)) return header[0];
  return header;
}

// 【補足】GET リクエストを 1 回だけ実行する低レベル関数。接続方法は 3 通り:
//   A. プロキシ無し: http.request / https.request で直接接続。
//   B. http の接続先 + プロキシ: プロキシに対して絶対 URL（path に targetUrl.href）で GET を送る
//      （HTTP プロキシの標準的な使い方）。
//   C. https の接続先 + プロキシ: プロキシに CONNECT を送ってトンネル（生の TCP 中継）を確立し、
//      その上で TLS を張ってから GET を送る。
// 状態管理:
//   - settled: resolve/reject を一度だけにするフラグ。
//   - cleanups: 作成したリクエスト・ソケットを破棄する関数のスタック。失敗時に逆順で実行する。
//   - signal（AbortSignal）: タイムアウトや外部からの中断で abort されたら即座に reject する。
// 呼び出し元: fetchBufferWithEnvProxy（リダイレクト追跡はそちらが担当）。
function executeHttpRequest(
  targetUrl: URL,
  proxyUrl: URL | undefined,
  signal: AbortSignal,
  tlsOptions?: tls.ConnectionOptions,
): Promise<SingleHopResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanups: Array<() => void> = [];

    const runCleanups = () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        try {
          fn();
        } catch {
          // Best-effort resource cleanup.
          // ベストエフォートのリソース解放（失敗しても無視する）。
        }
      }
    };

    const finishResolve = (result: SingleHopResult) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolvePromise(result);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      runCleanups();
      rejectPromise(error);
    };

    const abortError = (): Error => {
      if (signal.reason instanceof Error) return signal.reason;
      return new Error(`Request aborted: ${targetUrl.href}`);
    };

    const onAbort = () => {
      finishReject(abortError());
    };

    if (signal.aborted) {
      finishReject(abortError());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    // 【補足】レスポンス共通の処理。リダイレクト（3xx + Location）と非 2xx は本文を読まずに
    // （res.resume() でデータを捨てて）結果を返す。2xx は本文をすべて集めて Buffer にする。
    // 途中で接続が切れて本文が不完全（res.complete が false）ならエラー。
    // extraCleanup はレスポンス処理後にリクエストやソケットを閉じるための後処理。
    const attachResponseHandlers = (
      res: http.IncomingMessage,
      extraCleanup?: () => void,
    ) => {
      cleanups.push(() => res.destroy());
      const statusCode = res.statusCode ?? 0;
      const location = normalizeLocationHeader(res.headers.location);

      if (REDIRECT_STATUS_CODES.has(statusCode) && location) {
        finishResolve({ statusCode, location, body: Buffer.alloc(0) });
        res.resume();
        res.destroy();
        extraCleanup?.();
        return;
      }

      if (statusCode < 200 || statusCode >= 300) {
        finishResolve({ statusCode, location, body: Buffer.alloc(0) });
        res.resume();
        res.destroy();
        extraCleanup?.();
        return;
      }

      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        chunks.push(
          typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk),
        );
      });
      res.on('error', (error) => {
        finishReject(error);
      });
      res.on('end', () => {
        if (!res.complete) {
          finishReject(new Error(`Incomplete response from ${targetUrl.href}`));
          return;
        }
        finishResolve({
          statusCode,
          location,
          body: Buffer.concat(chunks),
        });
        extraCleanup?.();
      });
      res.on('close', () => {
        if (!settled && !res.complete) {
          finishReject(new Error(`Incomplete response from ${targetUrl.href}`));
        }
      });
    };

    const proxyAuth = proxyUrl ? formatProxyAuthorization(proxyUrl) : undefined;

    // 【補足】経路 A: プロキシ無しの直接接続。agent: false で接続プールを使わず、毎回新しい接続にする。
    if (!proxyUrl) {
      const requestFn =
        targetUrl.protocol === 'https:' ? https.request : http.request;
      const requestOptions: https.RequestOptions = {
        protocol: targetUrl.protocol,
        hostname: stripIpv6Brackets(targetUrl.hostname),
        port:
          targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80'),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'GET',
        headers: { Host: targetUrl.host, Connection: 'close' },
        agent: false,
        ...(targetUrl.protocol === 'https:' ? tlsOptions : undefined),
      };
      const req = requestFn(requestOptions, (res) =>
        attachResponseHandlers(res, () => req.destroy()),
      );
      cleanups.push(() => req.destroy());
      req.on('error', finishReject);
      req.end();
      return;
    }

    // 【補足】経路 B: http の接続先をプロキシ経由で取得。
    if (targetUrl.protocol === 'http:') {
      const proxyRequestFn =
        proxyUrl.protocol === 'https:' ? https.request : http.request;
      const headers: http.OutgoingHttpHeaders = {
        Host: targetUrl.host,
        Connection: 'close',
      };
      if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth;
      const req = proxyRequestFn(
        {
          protocol: proxyUrl.protocol,
          hostname: stripIpv6Brackets(proxyUrl.hostname),
          port:
            proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80'),
          path: targetUrl.href,
          method: 'GET',
          headers,
          agent: false,
          ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
        },
        (res) => attachResponseHandlers(res, () => req.destroy()),
      );
      cleanups.push(() => req.destroy());
      req.on('error', finishReject);
      req.end();
      return;
    }

    // HTTPS target through HTTP/HTTPS proxy via CONNECT tunnel.
    // 経路 C: https の接続先を、HTTP/HTTPS プロキシの CONNECT トンネル経由で取得する。
    // 【補足】手順:
    //   1. プロキシに「CONNECT host:port」を送る。
    //   2. 'connect' イベントでステータス 200 ならトンネル確立。tunnelSocket は接続先への生の TCP。
    //      head はトンネル確立時に既に受信済みのデータで、unshift でソケットに戻す。
    //   3. createConnection でトンネル上に TLS 接続を作り、その上で GET を送る。
    //      servername は TLS の SNI（接続先ホスト名の通知）で、IP アドレスのときは付けない。
    const authority = formatConnectAuthority(targetUrl);
    const connectHeaders: http.OutgoingHttpHeaders = { Host: authority };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    const proxyRequestFn =
      proxyUrl.protocol === 'https:' ? https.request : http.request;

    const connectReq = proxyRequestFn({
      protocol: proxyUrl.protocol,
      hostname: stripIpv6Brackets(proxyUrl.hostname),
      port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80'),
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      agent: false,
      ...(proxyUrl.protocol === 'https:' ? tlsOptions : undefined),
    });
    cleanups.push(() => connectReq.destroy());
    connectReq.on('error', finishReject);

    connectReq.on('connect', (proxyRes, tunnelSocket, head) => {
      if (settled) {
        tunnelSocket.destroy();
        return;
      }
      cleanups.push(() => tunnelSocket.destroy());
      tunnelSocket.on('error', finishReject);

      if (proxyRes.statusCode !== 200) {
        finishReject(
          new Error(
            `Proxy CONNECT ${authority} failed: HTTP ${proxyRes.statusCode ?? 0}`,
          ),
        );
        return;
      }

      if (head.length > 0) {
        tunnelSocket.unshift(head);
      }

      const rawHost = stripIpv6Brackets(targetUrl.hostname);
      const servername = isIP(rawHost) === 0 ? rawHost : undefined;
      let activeTlsSocket: tls.TLSSocket | undefined;

      // Do NOT pass `agent: false` alongside `createConnection`: Node's
      // ClientRequest instantiates a fresh default Agent on `agent: false`,
      // which bypasses `createConnection` and dials the target directly.
      // Leaving `agent` undefined with `createConnection` skips pooling and
      // sends the request exclusively over the upgraded tunnel socket.
      //
      // 日本語
      // `createConnection` と一緒に `agent: false` を渡してはならない。Node の ClientRequest は
      // `agent: false` のとき新しい既定 Agent を生成し、それが `createConnection` を無視して
      // 接続先に直接つなぎに行ってしまう。`createConnection` を指定して `agent` を未指定のままにすれば、
      // 接続プールを使わず、リクエストは確立済みのトンネルソケットだけを通って送られる。
      const tunneledReq = https.request(
        {
          protocol: 'https:',
          hostname: rawHost,
          port: targetUrl.port || '443',
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          headers: { Host: targetUrl.host, Connection: 'close' },
          createConnection: () => {
            const tlsSocket = tls.connect({
              ...tlsOptions,
              socket: tunnelSocket,
              ...(servername ? { servername } : undefined),
            });
            activeTlsSocket = tlsSocket;
            cleanups.push(() => tlsSocket.destroy());
            tlsSocket.on('error', finishReject);
            return tlsSocket;
          },
        },
        (res) =>
          attachResponseHandlers(res, () => {
            activeTlsSocket?.destroy();
            tunnelSocket.destroy();
          }),
      );
      cleanups.push(() => tunneledReq.destroy());
      tunneledReq.on('error', finishReject);
      tunneledReq.end();
    });

    connectReq.end();
  });
}

// 【補足】環境変数のプロキシ設定に従って URL の内容を Buffer として取得する（リダイレクト追跡付き）。
// 手順:
//   1. 内部用の AbortController を作り、外部の signal が中断されたら内部も中断する（中断の連鎖）。
//   2. timeoutMs 後に内部を中断するタイマーを設定。unref() でこのタイマーが Node の終了を妨げないようにする。
//   3. 最大 maxRedirects 回まで、executeHttpRequest → リダイレクトなら Location（相対 URL も可）へ移動、
//      を繰り返す。2xx なら本文を返し、それ以外のステータスは例外。
//   4. finally でタイマーと外部 signal のリスナーを必ず解除する。
// タイムアウトはリダイレクトを含めた全体に対してかかる点に注意。
export async function fetchBufferWithEnvProxy(
  url: string,
  options: FetchBufferWithEnvProxyOptions,
): Promise<Buffer> {
  const env = options.env ?? process.env;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const controller = new AbortController();
  let currentUrl = new URL(url);

  const onExternalAbort = () => {
    controller.abort(
      options.signal?.reason ??
        new Error(`Request aborted: ${currentUrl.href}`),
    );
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(
      new Error(
        `Request timed out after ${options.timeoutMs}ms: ${currentUrl.href}`,
      ),
    );
  }, options.timeoutMs);
  timer.unref?.();

  try {
    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw new Error(
          `Unsupported protocol for ${currentUrl.href}: ${currentUrl.protocol}`,
        );
      }
      const proxyUrl = resolveProxyUrlForTarget(currentUrl, env);
      const result = await executeHttpRequest(
        currentUrl,
        proxyUrl,
        controller.signal,
        options.tlsOptions,
      );

      if (REDIRECT_STATUS_CODES.has(result.statusCode) && result.location) {
        if (redirects === maxRedirects) {
          throw new Error(`${url}: too many redirects (>${maxRedirects})`);
        }
        currentUrl = new URL(result.location, currentUrl);
        continue;
      }

      if (result.statusCode < 200 || result.statusCode >= 300) {
        throw new Error(`${currentUrl.href}: HTTP ${result.statusCode}`);
      }
      return result.body;
    }

    throw new Error(`${url}: too many redirects (>${maxRedirects})`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

// 【補足】試す npm レジストリの一覧を優先順に返す: npm_config_registry → NPM_CONFIG_REGISTRY →
// 公式（registry.npmjs.org）。末尾スラッシュを除いて正規化し、重複は除く。クエリやハッシュ付き・
// http(s) 以外・不正な URL は無視する。社内ミラーがあればそれを先に使い、公式は最後の手段になる。
export function resolveRegistryUrls(env: NodeJS.ProcessEnv): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const addCandidate = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      if (parsed.search || parsed.hash) return;
      const normalized = `${parsed.origin}${parsed.pathname}`.replace(
        /\/+$/,
        '',
      );
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    } catch {
      // Ignore malformed registry overrides and fall back to npmjs.
      // 不正なレジストリ指定は無視し、npmjs（公式）にフォールバックする。
    }
  };

  addCandidate(env['npm_config_registry']);
  addCandidate(env['NPM_CONFIG_REGISTRY']);
  addCandidate(DEFAULT_REGISTRY_URL);
  return urls;
}

// 【補足】npm レジストリ上の tarball の URL を組み立てる。npm の慣習で、スコープ付きパッケージでも
// ファイル名部分はスコープを除いた名前になる。
// 例: ("https://registry.npmjs.org", "@qwen-code/qwen-code", "1.2.3")
//   → "https://registry.npmjs.org/@qwen-code/qwen-code/-/qwen-code-1.2.3.tgz"
export function buildPackageTarballUrl(
  registryUrl: string,
  packageName: string,
  version: string,
): string {
  const base = registryUrl.replace(/\/+$/, '');
  const unscoped = packageName.includes('/')
    ? packageName.slice(packageName.lastIndexOf('/') + 1)
    : packageName;
  return `${base}/${packageName}/-/${unscoped}-${version}.tgz`;
}

// 【補足】パスの 1 要素として安全か（ディレクトリ区切り・"."・".."・NUL 文字を含まないか）を判定する。
// バージョン文字列やファイル名をパスに連結する前に確認し、"../../etc" のような
// パストラバーサル（意図しない場所への読み書き）を防ぐ。
function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment === basename(segment) &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

// 【補足】キャッシュディレクトリを決める（末尾にバージョンのサブディレクトリを付ける）。優先順:
//   QWEN_TRANSCRIPT_RENDERER_CACHE_DIR（明示指定）→ XDG_CACHE_HOME（Linux の慣習）→ HOME/.cache
//   → LOCALAPPDATA（Windows）→ USERPROFILE/.cache → os.homedir()/.cache。
// バージョンが不正（パスとして危険）なら undefined を返し、キャッシュを使わない。
export function resolvePublishedRendererCacheDir(
  env: NodeJS.ProcessEnv,
  version: string,
): string | undefined {
  if (!isSafePathSegment(version)) return undefined;

  const explicit = env['QWEN_TRANSCRIPT_RENDERER_CACHE_DIR']?.trim();
  if (explicit) return resolve(explicit, version);

  const xdgCache = env['XDG_CACHE_HOME']?.trim();
  if (xdgCache) {
    return join(xdgCache, 'qwen-code', 'published-renderer-cache', version);
  }

  const home = env['HOME']?.trim();
  if (home) {
    return join(
      home,
      '.cache',
      'qwen-code',
      'published-renderer-cache',
      version,
    );
  }

  const localAppData = env['LOCALAPPDATA']?.trim();
  if (localAppData) {
    return join(localAppData, 'qwen-code', 'published-renderer-cache', version);
  }

  const userProfile = env['USERPROFILE']?.trim();
  if (userProfile) {
    return join(
      userProfile,
      '.cache',
      'qwen-code',
      'published-renderer-cache',
      version,
    );
  }

  try {
    const fallbackHome = homedir();
    if (fallbackHome) {
      return join(
        fallbackHome,
        '.cache',
        'qwen-code',
        'published-renderer-cache',
        version,
      );
    }
  } catch {
    return undefined;
  }

  return undefined;
}

// 【補足】取得したバイト列がサイズと SHA-384 ハッシュ（SRI 形式）の両方で期待値と一致するか検証し、
// 不一致なら取得元（sourceLabel）とファイル名を含むエラーを投げる。CDN・npm・キャッシュの
// どの経路でも必ず通すことで、改ざんや破損したファイルをテストに使わないようにする。
// `Pick<T, K>` は型 T から指定したプロパティだけを取り出した型を作るユーティリティ型。
export function verifyPublishedAssetBytes(
  asset: Buffer,
  spec: Pick<PublishedRendererAssetSpec, 'file' | 'bytes' | 'integrity'>,
  sourceLabel: string,
): void {
  if (asset.byteLength !== spec.bytes) {
    throw new Error(
      `${sourceLabel} (${spec.file}): expected ${spec.bytes} bytes, got ${asset.byteLength}`,
    );
  }
  const actualIntegrity = `sha384-${createHash('sha384').update(asset).digest('base64')}`;
  if (actualIntegrity !== spec.integrity) {
    throw new Error(
      `${sourceLabel} (${spec.file}): expected integrity ${spec.integrity}, got ${actualIntegrity}`,
    );
  }
}

// 【補足】キャッシュ上のファイル名。integrity のハッシュ先頭 16 桁を付けるので、期待ハッシュが
// 変われば別ファイル名になり、古いキャッシュを誤って使わない。
function cacheEntryFilename(spec: PublishedRendererAssetSpec): string {
  const hashTag = createHash('sha256')
    .update(spec.integrity)
    .digest('hex')
    .slice(0, 16);
  return `${spec.file}.${hashTag}`;
}

// 【補足】キャッシュから全ファイルを読み、すべて検証に通った場合だけ返す。1 つでも欠けていたり
// 不一致だったりすれば undefined（＝ネットワークから取り直す）。
function readVerifiedCache(
  cacheDir: string,
  assets: readonly PublishedRendererAssetSpec[],
): Buffer[] | undefined {
  try {
    const loaded: Buffer[] = [];
    for (const spec of assets) {
      if (!isSafePathSegment(spec.file)) return undefined;
      const entryPath = join(cacheDir, cacheEntryFilename(spec));
      const data = readFileSync(entryPath);
      verifyPublishedAssetBytes(data, spec, `cache ${entryPath}`);
      loaded.push(data);
    }
    return loaded;
  } catch {
    return undefined;
  }
}

// 【補足】検証済みのバイト列をキャッシュに書く。一意な一時ファイルに書いてから rename で置き換える
// （アトミックな書き込み）ので、並行して動く別のテストプロセスが書きかけのファイルを読むことはない。
// finally の rmSync は rename 失敗時に一時ファイルを残さないため（rename 成功後は既に存在しない）。
function writeVerifiedCache(
  cacheDir: string,
  assets: readonly PublishedRendererAssetSpec[],
  buffers: readonly Buffer[],
): void {
  try {
    mkdirSync(cacheDir, { recursive: true });
    for (let index = 0; index < assets.length; index += 1) {
      const spec = assets[index]!;
      if (!isSafePathSegment(spec.file)) continue;
      const targetPath = join(cacheDir, cacheEntryFilename(spec));
      const tmpPath = join(
        cacheDir,
        `.${cacheEntryFilename(spec)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
      );
      try {
        writeFileSync(tmpPath, buffers[index]!);
        renameSync(tmpPath, targetPath);
      } finally {
        rmSync(tmpPath, { force: true });
      }
    }
  } catch {
    // Caching is an optimization; read-only or contended cache directories must
    // never fail a test that already holds verified bytes in memory.
    // キャッシュは最適化にすぎない。読み取り専用や競合中のキャッシュディレクトリのせいで、
    // 検証済みのバイト列をすでにメモリに持っているテストを失敗させてはならない。
  }
}

// 【補足】tar コマンドで tarball（gzip 圧縮）から package/<file> だけを標準出力に取り出す
// （-x 展開、-O 標準出力へ、-z gzip、-f - 標準入力から）。npm の tarball は中身が package/ 配下にある。
// maxBuffer を期待サイズ + 1 にして、想定より大きいファイルはエラーにする。
function defaultExtractFromTarball(
  tarball: Buffer,
  file: string,
  maxBytes: number,
): Buffer {
  if (!isSafePathSegment(file)) {
    throw new Error(`Refusing to extract unsafe archive path: ${file}`);
  }
  return execFileSync('tar', ['-xOzf', '-', `package/${file}`], {
    input: tarball,
    maxBuffer: maxBytes + 1,
    timeout: 30_000,
  });
}

// 【補足】エラーメッセージに cause（原因となった下位のエラー、例: ECONNRESET）を付け足して 1 行にする。
// 最終的な失敗メッセージで、各経路がなぜ失敗したのかを読み取れるようにするため。
function formatErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message || error.name];
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    const suffix = code ? `${code}: ${cause.message}` : cause.message;
    if (suffix && !parts[0]!.includes(suffix)) parts.push(`cause: ${suffix}`);
  } else if (cause !== undefined) {
    parts.push(`cause: ${String(cause)}`);
  }
  return parts.join(' (') + (parts.length > 1 ? ')' : '');
}

// 【補足】公開済みレンダラーのファイル群を取得するエントリポイント。手順:
//   1. キャッシュに検証済みの全ファイルがあればそれを返す。
//   2. CDN から全ファイルを並列取得（Promise.all）。1 つでも失敗したら cdnAbort で残りの取得も
//      中断し、失敗を記録して次の経路へ進む。成功したらキャッシュに書いて返す。
//   3. レジストリ（ミラー → 公式）を順に試し、tarball から各ファイルを取り出して検証する。
//      タイムアウトは、ミラーには 60 秒をミラー数で割った値、公式にはミラーがあれば 150 秒、
//      無ければ 180 秒を使う（ミラーで時間を使い切って公式を試せなくなることを防ぐ配分）。
//   4. すべて失敗したら、各経路の失敗理由を列挙した AggregateError（複数エラーをまとめる例外）を投げる。
export async function loadPublishedRendererAssets(
  options: LoadPublishedRendererAssetsOptions,
): Promise<Buffer[]> {
  const env = options.env ?? process.env;
  const cacheDir =
    options.cacheDir === null
      ? undefined
      : (options.cacheDir ??
        resolvePublishedRendererCacheDir(env, options.version));

  if (cacheDir) {
    const cached = readVerifiedCache(cacheDir, options.assets);
    if (cached) return cached;
  }

  const fetchBytes =
    options.fetchBytes ??
    ((url: string, timeoutMs: number, signal?: AbortSignal) =>
      fetchBufferWithEnvProxy(url, {
        timeoutMs,
        env,
        maxRedirects: options.maxRedirects,
        signal,
        tlsOptions: options.tlsOptions,
      }));
  const extractFromTarball =
    options.extractFromTarball ?? defaultExtractFromTarball;

  const failures: Array<{ label: string; error: unknown }> = [];
  const cdnTimeoutMs = options.cdnTimeoutMs ?? DEFAULT_CDN_TIMEOUT_MS;
  const cdnAbort = new AbortController();

  try {
    const assets = await Promise.all(
      options.assets.map(async (spec) => {
        try {
          const bytes = await fetchBytes(
            spec.url,
            cdnTimeoutMs,
            cdnAbort.signal,
          );
          verifyPublishedAssetBytes(bytes, spec, spec.url);
          return bytes;
        } catch (error) {
          cdnAbort.abort(error);
          throw error;
        }
      }),
    );
    if (cacheDir) writeVerifiedCache(cacheDir, options.assets, assets);
    return assets;
  } catch (cdnFailure) {
    cdnAbort.abort(cdnFailure);
    failures.push({ label: 'CDN', error: cdnFailure });
  }

  const registries = resolveRegistryUrls(env);
  const customMirrorCount = registries.filter(
    (registry) => registry !== DEFAULT_REGISTRY_URL,
  ).length;
  const hasCustomMirror = customMirrorCount > 0;
  const mirrorTimeoutMs =
    options.mirrorRegistryTimeoutMs ??
    (customMirrorCount > 0
      ? Math.floor(DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS / customMirrorCount)
      : DEFAULT_MIRROR_REGISTRY_TIMEOUT_MS);

  for (const registry of registries) {
    const isDefaultRegistry = registry === DEFAULT_REGISTRY_URL;
    const timeoutMs =
      options.registryTimeoutMs ??
      (isDefaultRegistry
        ? hasCustomMirror
          ? DEFAULT_FALLBACK_REGISTRY_TIMEOUT_MS
          : DEFAULT_PRIMARY_REGISTRY_TIMEOUT_MS
        : mirrorTimeoutMs);
    const tarballUrl = buildPackageTarballUrl(
      registry,
      options.packageName,
      options.version,
    );
    try {
      const tarball = await fetchBytes(tarballUrl, timeoutMs);
      const assets = options.assets.map((spec) => {
        const extracted = extractFromTarball(tarball, spec.file, spec.bytes);
        verifyPublishedAssetBytes(extracted, spec, tarballUrl);
        return extracted;
      });
      if (cacheDir) writeVerifiedCache(cacheDir, options.assets, assets);
      return assets;
    } catch (registryFailure) {
      failures.push({ label: `npm (${registry})`, error: registryFailure });
    }
  }

  const details = failures
    .map(({ label, error }) => `  - ${label}: ${formatErrorDetail(error)}`)
    .join('\n');
  throw new AggregateError(
    failures.map(({ error }) => error),
    `Cannot load the published renderer from the CDN or npm:\n${details}`,
  );
}
