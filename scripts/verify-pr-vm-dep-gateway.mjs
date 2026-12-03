#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-owned read-only allowlist dependency gateway (vsock port 55, D3 / §12.4).
 *
 * Gives NIC-less `/verify-pr` microVMs read-only access to explicitly approved
 * npm, Maven, and browser mirrors without exposing arbitrary outbound proxies,
 * HTTP CONNECT tunnels, host services, private networks, link-local addresses,
 * or cloud metadata endpoints.
 *
 * Security invariants enforced outside the VM on every hop:
 *   - Read-only methods only (`GET`, `HEAD`); `CONNECT` and mutations refused.
 *   - Per-round token (`timingSafeEqual`) + host `tokenFile` revocation.
 *   - HTTPS + port 443 only by default; bare IP literals refused.
 *   - Single DNS resolution per hop (`all: true`); if ANY resolved IP is
 *     non-public (loopback, RFC1918, CGNAT/Aliyun metadata, link-local/AWS
 *     metadata, ULA, IPv4-mapped/NAT64/6to4/Teredo, multicast, reserved), the
 *     entire request is rejected fail-closed.
 *   - Pinned-IP direct connection (custom `lookup` callback + TLS `servername`
 *     pinning + `rejectUnauthorized: true`) eliminates DNS-rebinding TOCTOU.
 *   - Manual per-hop redirect validation (`maxRedirects = 5`).
 *   - Bounded concurrency, request count, single-response bytes, total bytes,
 *     and request/idle timeouts; sensitive client headers stripped upstream.
 *
 * 日本語
 * ホストが管理する、許可リスト方式・読み取り専用の依存パッケージ取得ゲートウェイ（vsock ポート 55、設計 D3 / §12.4）。
 *
 * NIC を持たない `/verify-pr` 用 microVM に、明示的に承認した npm・Maven・ブラウザ（Playwright）の
 * ミラーへの読み取り専用アクセスだけを与える。任意の外向きプロキシ、HTTP CONNECT トンネル、
 * ホスト上のサービス、プライベートネットワーク、リンクローカルアドレス、クラウドのメタデータ
 * エンドポイントには到達させない。
 *
 * VM の外側で、すべてのホップ（リダイレクトの各段）に対して以下のセキュリティ不変条件を強制する:
 *   - 読み取り系メソッド（`GET`, `HEAD`）のみ。`CONNECT` や更新系メソッドは拒否。
 *   - ラウンドごとのトークン（`timingSafeEqual` で比較）+ ホストの `tokenFile` による失効。
 *   - 既定では HTTPS かつポート 443 のみ。IP アドレス直書きは拒否。
 *   - ホップごとに DNS 解決は 1 回（`all: true`）。解決された IP のうち 1 つでも非公開アドレス
 *     （ループバック、RFC1918、CGNAT/Aliyun メタデータ、リンクローカル/AWS メタデータ、ULA、
 *     IPv4 射影/NAT64/6to4/Teredo、マルチキャスト、予約済み）があれば、リクエスト全体を
 *     fail-closed で拒否する。
 *   - 検証済み IP へ直接接続（独自の `lookup` コールバック + TLS の `servername` 固定 +
 *     `rejectUnauthorized: true`）することで、DNS リバインディングによる TOCTOU（検査時と使用時の食い違い）を排除する。
 *   - リダイレクトはホップごとに手動で検証する（`maxRedirects = 5`）。
 *   - 同時接続数・リクエスト数・1 レスポンスのバイト数・合計バイト数・リクエスト/アイドルの
 *     タイムアウトに上限を設け、機微なクライアントヘッダーは上流へ転送しない。
 */

// 【補足】このファイルの役割:
// ゲスト VM 内で `npm install` などが必要なとき、ホスト側でこのゲートウェイが代理取得する。
// ゲストは `http://.../t/<token>/<route>/<path>`（route は npm / maven など）形式で要求し、
// ゲートウェイが許可済みミラーの HTTPS URL に組み立て直して取得・中継する。SSRF（ゲストから
// ホスト内部やクラウドのメタデータへ到達される攻撃）を防ぐのが主眼。
// 利用元: scripts/verify-pr-vm-runner.mjs 等がサーバーを起動し、接続情報（port/token/nonce/routes）を
// scripts/verify-pr-vm-channel.mjs の buildInputManifest() の depGateway としてゲストへ渡す。
// CLI としても単独起動できる（main() 参照）。テストは scripts/tests/verify-pr-vm-dep-gateway.test.js。

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isEntryPoint } from './lib/entry-point.js';
import { isTokenFileRevoked } from './verify-pr-model-proxy.mjs';

export const DEFAULT_DEP_VSOCK_PORT = 55;
export const DEFAULT_MAX_CONNECTIONS = 16;
export const DEFAULT_MAX_REQUESTS = 500;
export const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;
const MAX_POLICY_EVENTS = 64;

// 【補足】既定のミラー定義。キーがルート名（URL の `<route>` 部分）、baseUrl が転送先の起点、
// allowedHosts はリダイレクト先として許可するホスト（例: npmmirror は tarball を cdn へリダイレクトする）。
// Object.freeze で実行時の書き換えを防いでいる（Java の Collections.unmodifiableMap に近い）。
export const DEFAULT_ALLOWED_MIRRORS = Object.freeze({
  npm: Object.freeze({
    baseUrl: 'https://registry.npmjs.org',
    allowedHosts: Object.freeze(['registry.npmjs.org']),
  }),
  npmmirror: Object.freeze({
    baseUrl: 'https://registry.npmmirror.com',
    allowedHosts: Object.freeze([
      'registry.npmmirror.com',
      'cdn.npmmirror.com',
      'registry.npmjs.org',
    ]),
  }),
  maven: Object.freeze({
    baseUrl: 'https://repo1.maven.org/maven2',
    allowedHosts: Object.freeze(['repo1.maven.org']),
  }),
  browser: Object.freeze({
    baseUrl: 'https://cdn.playwright.dev',
    allowedHosts: Object.freeze([
      'cdn.playwright.dev',
      'playwright.azureedge.net',
      'playwright-akamai.azureedge.net',
      'playwright-verizon.azureedge.net',
    ]),
  }),
});

// 【補足】上流へ転送してよいリクエストヘッダーの許可リスト。認証系（Authorization 等）や
// Cookie はここに無いので転送されない（ゲートウェイ用トークンを上流へ漏らさないため）。
const SAFE_FORWARD_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'if-none-match',
  'if-modified-since',
  'range',
  'user-agent',
]);

// 【補足】ゲストへ返さないレスポンスヘッダー。接続単位でのみ意味を持つ hop-by-hop ヘッダーと、
// set-cookie を除外する。
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ROUTE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
// 【補足】`0x7f.1`、`017700000001`、`2130706433` のような、URL パーサーが IPv4 として解釈し得る
// 数値表記のホスト名を検出する。これらは名前に見えても実質 IP 直書きなので拒否する。
const NUMERIC_IPV4_LIKE_RE =
  /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i;

// 【補足】ドット区切り 10 進の IPv4 を 32 ビット符号なし整数に変換する（不正なら null）。
// `>>> 0` は JS のビット演算結果（符号付き 32 ビット）を符号なしに戻すためのイディオム。
// 先頭ゼロ（例: 010）は 8 進と誤解される余地があるので受け付けない。
function ipv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

const BLOCKED_IPV4_RANGES = [
  // [networkUint32, maskUint32, reason]
  // （訳）各要素は [ネットワークアドレス(uint32), マスク(uint32), 拒否理由]。
  // 【補足】IP を mask で AND した値が network と一致すれば、その範囲に含まれる（ブロック対象）。
  [0x00000000, 0xff000000, 'unspecified-0/8'],
  [0x0a000000, 0xff000000, 'rfc1918-10/8'],
  [0x64400000, 0xffc00000, 'cgnat-100.64/10'], // includes Aliyun metadata 100.100.100.200 （Aliyun のメタデータ 100.100.100.200 を含む）
  [0x7f000000, 0xff000000, 'loopback-127/8'],
  [0xa9fe0000, 0xffff0000, 'link-local-169.254/16'], // includes cloud metadata 169.254.169.254 （クラウドのメタデータ 169.254.169.254 を含む）
  [0xac100000, 0xfff00000, 'rfc1918-172.16/12'],
  [0xc0000000, 0xffffff00, 'ietf-protocol-192.0.0/24'],
  [0xc0000200, 0xffffff00, 'test-net-1-192.0.2/24'],
  [0xc0586300, 0xffffff00, '6to4-relay-192.88.99/24'],
  [0xc0a80000, 0xffff0000, 'rfc1918-192.168/16'],
  [0xc6120000, 0xfffe0000, 'benchmark-198.18/15'],
  [0xc6336400, 0xffffff00, 'test-net-2-198.51.100/24'],
  [0xcb007100, 0xffffff00, 'test-net-3-203.0.113/24'],
  [0xe0000000, 0xf0000000, 'multicast-224/4'],
  [0xf0000000, 0xf0000000, 'reserved-240/4'],
];

// 【補足】IPv6 文字列を 8 個の 16 ビット値の配列に展開する（不正なら null）。
// `::` の省略を補い、末尾の埋め込み IPv4（例: ::ffff:1.2.3.4）も 2 グループに変換する。
// ゾーン ID（%eth0 など）付きは拒否。展開後の配列で、各種特殊アドレス範囲を判定しやすくする。
function expandIpv6Groups(rawIp) {
  const lower = rawIp.toLowerCase();
  if (lower.includes('%')) return null;

  let working = lower;
  // Convert trailing embedded IPv4 (e.g. ::ffff:169.254.169.254) into two hex groups.
  // （訳）末尾に埋め込まれた IPv4（例: ::ffff:169.254.169.254）を 16 進 2 グループに変換する。
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToUint32(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const fill = new Array(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

/**
 * Returns `{ blocked: boolean, reason: string | null }` for any IPv4 or IPv6
 * literal. Fails closed on unparseable, zone-qualified, loopback, private,
 * CGNAT/metadata, link-local, multicast, IPv4-mapped/NAT64/6to4/Teredo, and
 * non-global-unicast addresses.
 *
 * 日本語
 * IPv4 / IPv6 のアドレス文字列に対して `{ blocked: boolean, reason: string | null }` を返す。
 * 解析できないもの、ゾーン付き、ループバック、プライベート、CGNAT/メタデータ、リンクローカル、
 * マルチキャスト、IPv4 射影/NAT64/6to4/Teredo、グローバルユニキャスト以外のアドレスは
 * すべてブロックする（fail-closed）。
 * 【補足】IPv4 射影（::ffff:a.b.c.d）や NAT64 などは「IPv6 に見えて実は IPv4 の内部アドレスに
 * 届く」抜け道になり得るため、範囲ごと拒否している。Teredo（2001:0::/32）は
 * 2001::/23 の IETF 特殊用途範囲の判定に含まれる。
 */
export function isBlockedIpAddress(rawIp) {
  if (typeof rawIp !== 'string') {
    return { blocked: true, reason: 'invalid-ip-type' };
  }
  const ip = rawIp.trim();
  if (!ip || ip.includes('%')) {
    return { blocked: true, reason: 'empty-or-zone-qualified-ip' };
  }
  const family = isIP(ip);
  if (family === 4) {
    const n = ipv4ToUint32(ip);
    if (n === null) return { blocked: true, reason: 'invalid-ipv4' };
    for (const [network, mask, reason] of BLOCKED_IPV4_RANGES) {
      if ((n & mask) >>> 0 === network >>> 0) {
        return { blocked: true, reason };
      }
    }
    return { blocked: false, reason: null };
  }
  if (family === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return { blocked: true, reason: 'invalid-ipv6' };
    const allZero = g.every((v) => v === 0);
    if (allZero) return { blocked: true, reason: 'ipv6-unspecified' };
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 1
    ) {
      return { blocked: true, reason: 'ipv6-loopback' };
    }
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0xffff
    ) {
      return { blocked: true, reason: 'ipv6-ipv4-mapped' };
    }
    if (
      g[0] === 0 &&
      g[1] === 0 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0
    ) {
      return { blocked: true, reason: 'ipv6-ipv4-compatible' };
    }
    if (
      g[0] === 0x0064 &&
      g[1] === 0xff9b &&
      ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)
    ) {
      return { blocked: true, reason: 'ipv6-nat64' };
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
      return { blocked: true, reason: 'ipv6-discard' };
    }
    if ((g[0] & 0xfe00) === 0xfc00) {
      return { blocked: true, reason: 'ipv6-ula-private' };
    }
    if ((g[0] & 0xffc0) === 0xfe80) {
      return { blocked: true, reason: 'ipv6-link-local' };
    }
    if ((g[0] & 0xffc0) === 0xfec0) {
      return { blocked: true, reason: 'ipv6-site-local' };
    }
    if ((g[0] & 0xff00) === 0xff00) {
      return { blocked: true, reason: 'ipv6-multicast' };
    }
    if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0x0000) {
      return { blocked: true, reason: 'ipv6-ietf-special-2001::/23' };
    }
    if (g[0] === 0x2001 && g[1] === 0x0db8) {
      return { blocked: true, reason: 'ipv6-documentation' };
    }
    if (g[0] === 0x2002) {
      return { blocked: true, reason: 'ipv6-6to4' };
    }
    if ((g[0] & 0xe000) !== 0x2000) {
      return { blocked: true, reason: 'ipv6-non-global-unicast' };
    }
    return { blocked: false, reason: null };
  }
  return { blocked: true, reason: 'unparseable-ip' };
}

// 【補足】ホスト名を比較用に正規化する（小文字化、IPv6 の角括弧除去、末尾ドット 1 つの除去）。
// 空白・スラッシュ・@・NUL・改行を含むもの、末尾ドットが 2 つ以上のものは null（不正）。
// 末尾ドットを落とすのは、`registry.npmjs.org.` で許可リスト照合をすり抜けられないようにするため。
export function normalizeHostname(rawHost) {
  if (typeof rawHost !== 'string') return null;
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host || host.endsWith('.') || /[\s/\\@\0\r\n]/.test(host)) {
    return null;
  }
  return host;
}

/**
 * Validates protocol, port, and hostname allowlist for a target dependency URL.
 * Rejects credentials in URLs, bare/obfuscated IP literals, non-443 ports, and
 * non-allowlisted hosts.
 *
 * 日本語
 * 依存先 URL のプロトコル・ポート・ホスト名が許可リストに合っているかを検証する。
 * URL 内の認証情報（user:pass@）、IP 直書き（難読化表記を含む）、443 以外のポート、
 * 許可リストにないホストは拒否する。
 * 【補足】戻り値は `{ ok: true, url, hostname, port, protocol }` か
 * `{ ok: false, category, reason }`。category（host/port/protocol）は呼び出し元で
 * 拒否統計（stats.rejectedHost 等）の振り分けに使う。DNS 解決はここでは行わない
 * （resolveAndValidateHost() の担当）。
 */
export function validateTargetUrl(
  rawUrl,
  {
    allowedHosts,
    allowedPorts = new Set([443]),
    allowInsecureHttp = false,
  } = {},
) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, category: 'host', reason: 'invalid-url' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, category: 'host', reason: 'userinfo-refused' };
  }
  if (parsed.protocol !== 'https:') {
    if (!(allowInsecureHttp && parsed.protocol === 'http:')) {
      return {
        ok: false,
        category: 'protocol',
        reason: `disallowed-protocol:${parsed.protocol}`,
      };
    }
  }
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (
    !Number.isSafeInteger(effectivePort) ||
    effectivePort < 1 ||
    effectivePort > 65535 ||
    !allowedPorts.has(effectivePort)
  ) {
    return {
      ok: false,
      category: 'port',
      reason: `disallowed-port:${effectivePort}`,
    };
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) {
    return { ok: false, category: 'host', reason: 'invalid-hostname' };
  }
  if (isIP(hostname) !== 0 || NUMERIC_IPV4_LIKE_RE.test(hostname)) {
    return { ok: false, category: 'host', reason: 'ip-literal-refused' };
  }
  if (!allowedHosts || !allowedHosts.has(hostname)) {
    return {
      ok: false,
      category: 'host',
      reason: `host-not-allowlisted:${hostname}`,
    };
  }
  return {
    ok: true,
    url: parsed,
    hostname,
    port: effectivePort,
    protocol: parsed.protocol,
  };
}

/**
 * Performs a single DNS lookup for `hostname`, verifies EVERY returned address
 * is a public unicast IP, and returns the pinned address for direct connection
 * (preventing DNS-rebinding TOCTOU).
 *
 * 日本語
 * `hostname` の DNS 解決を 1 回だけ行い、返ってきたアドレスが「すべて」公開ユニキャスト IP で
 * あることを確認したうえで、直接接続に使う固定（pinned）アドレスを返す
 * （DNS リバインディングによる TOCTOU を防ぐ）。
 * 【補足】DNS リバインディング: 検査時は公開 IP を返し、実際の接続時には 127.0.0.1 などを返す
 * 攻撃。ここで得た pinnedAddress を forwardWithValidation() の pinnedLookup で使い、
 * 接続時に再解決させないことで防ぐ。
 */
export async function resolveAndValidateHost(
  hostname,
  {
    resolveHost = (h) => dnsLookup(h, { all: true, verbatim: true }),
    // Strictly for in-process loopback test fixtures; never exposed via CLI or env.
    // （訳）同一プロセス内のループバック用テストフィクスチャ専用。CLI や環境変数からは決して有効化できない。
    unsafeDisableIpGuardForTest = false,
  } = {},
) {
  let records;
  try {
    records = await resolveHost(hostname);
  } catch (error) {
    return {
      ok: false,
      category: 'upstream',
      reason: `dns-lookup-failed:${error.code ?? error.message}`,
    };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, category: 'ip', reason: 'dns-returned-empty' };
  }
  const normalized = [];
  for (const rec of records) {
    const address =
      typeof rec === 'string'
        ? rec
        : typeof rec?.address === 'string'
          ? rec.address
          : '';
    const family = isIP(address);
    if (family !== 4 && family !== 6) {
      return {
        ok: false,
        category: 'ip',
        reason: `dns-invalid-address:${address}`,
      };
    }
    if (!unsafeDisableIpGuardForTest) {
      const check = isBlockedIpAddress(address);
      if (check.blocked) {
        return {
          ok: false,
          category: 'ip',
          reason: `blocked-ip:${address}(${check.reason})`,
        };
      }
    }
    normalized.push({ address, family });
  }
  return {
    ok: true,
    pinnedAddress: normalized[0].address,
    pinnedFamily: normalized[0].family,
    allAddresses: normalized,
  };
}

// 【補足】トークンを定数時間で比較する。通常の `===` は先頭から違う文字が見つかった時点で終わるため、
// 応答時間の差からトークンを 1 文字ずつ推測される（タイミング攻撃）恐れがある。
// timingSafeEqual は長さが違うと例外になるので、先に長さを比べている。
function timingSafeTokenEquals(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// 【補足】ミラー設定を検証・正規化し、ルート名 → `{ route, origin, basePath, baseUrl }` の Map と、
// 全ミラー分を合わせた許可ホストの Set を返す。baseUrl は https 必須（テスト用の allowInsecureHttp を除く）、
// 認証情報埋め込みや IP 直書きは起動時に例外にする（設定ミスを早期に検出）。
function normalizeMirrorsConfig(
  mirrors,
  extraAllowedHosts = [],
  { allowInsecureHttp = false } = {},
) {
  const source = mirrors ?? DEFAULT_ALLOWED_MIRRORS;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('mirrors must be an object mapping route names to configs');
  }
  const normalizedMirrors = new Map();
  const allowedHosts = new Set();

  for (const [route, rawEntry] of Object.entries(source)) {
    if (!ROUTE_NAME_RE.test(route)) {
      throw new Error(`invalid dependency mirror route name: ${route}`);
    }
    const baseUrlStr =
      typeof rawEntry === 'string' ? rawEntry : rawEntry?.baseUrl;
    if (typeof baseUrlStr !== 'string' || !baseUrlStr.trim()) {
      throw new Error(`mirror ${route} requires a non-empty baseUrl`);
    }
    const parsed = new URL(baseUrlStr);
    if (parsed.username || parsed.password) {
      throw new Error(`mirror ${route} baseUrl must not embed credentials`);
    }
    if (
      parsed.protocol !== 'https:' &&
      !(allowInsecureHttp && parsed.protocol === 'http:')
    ) {
      throw new Error(
        `mirror ${route} baseUrl must use https: (got ${parsed.protocol})`,
      );
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host || isIP(host) !== 0 || NUMERIC_IPV4_LIKE_RE.test(host)) {
      throw new Error(
        `mirror ${route} baseUrl hostname must be a domain name (got ${parsed.hostname})`,
      );
    }
    allowedHosts.add(host);
    const extra = Array.isArray(rawEntry?.allowedHosts)
      ? rawEntry.allowedHosts
      : [];
    for (const h of extra) {
      const norm = normalizeHostname(h);
      if (!norm || isIP(norm) !== 0 || NUMERIC_IPV4_LIKE_RE.test(norm)) {
        throw new Error(`invalid allowedHost for mirror ${route}: ${h}`);
      }
      allowedHosts.add(norm);
    }
    const basePath = parsed.pathname.replace(/\/+$/, '');
    normalizedMirrors.set(route, {
      route,
      origin: parsed.origin,
      basePath,
      baseUrl: `${parsed.origin}${basePath}`,
    });
  }
  for (const h of extraAllowedHosts) {
    const norm = normalizeHostname(h);
    if (!norm || isIP(norm) !== 0 || NUMERIC_IPV4_LIKE_RE.test(norm)) {
      throw new Error(`invalid allowedHost: ${h}`);
    }
    allowedHosts.add(norm);
  }
  if (normalizedMirrors.size === 0) {
    throw new Error(
      'dependency gateway requires at least one configured mirror',
    );
  }
  return { normalizedMirrors, allowedHosts };
}

// 【補足】ゲストが指定したサブパスを、ミラーの origin + basePath の下に連結して転送先 URL を作る。
// NUL・改行・バックスラッシュ・`#` を含むもの、デコード後に `..` セグメントを含むもの、
// 結果の origin や basePath がミラーの範囲から外れるものは null（拒否）。
// 例: mirror=npm, subpath=`/lodash` → `https://registry.npmjs.org/lodash`。
function buildMirrorTargetUrl(mirror, rawSubpath) {
  if (typeof rawSubpath !== 'string' || /[\0\r\n\\#]/.test(rawSubpath)) {
    return null;
  }
  const qIdx = rawSubpath.indexOf('?');
  const pathPart = qIdx === -1 ? rawSubpath : rawSubpath.slice(0, qIdx);
  const queryPart = qIdx === -1 ? '' : rawSubpath.slice(qIdx);
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  if (/[\0\r\n\\]/.test(decoded)) return null;
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return null;
  }
  const normalizedSub = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  const candidate = `${mirror.origin}${mirror.basePath}${normalizedSub}${queryPart}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.origin !== mirror.origin) return null;
  if (
    mirror.basePath !== '' &&
    parsed.pathname !== mirror.basePath &&
    !parsed.pathname.startsWith(`${mirror.basePath}/`)
  ) {
    return null;
  }
  return parsed.toString();
}

// 【補足】絶対 URL 形式（プロキシ形式）のリクエストで使うトークンをヘッダーから取り出す。
// 優先順位: `x-qwen-dep-token` → `Proxy-Authorization: Bearer` → `Authorization: Bearer`。
function extractHeaderToken(req) {
  const direct = req.headers['x-qwen-dep-token'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const proxyAuth = req.headers['proxy-authorization'];
  if (typeof proxyAuth === 'string') {
    const bearer = proxyAuth.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return bearer[1];
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const bearer = auth.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return bearer[1];
  }
  return null;
}

/**
 * Creates a host-side allowlist-only read-only dependency gateway HTTP server.
 * Caller binds it to a per-round Unix domain socket (`v.sock_55` / `dg.sock`)
 * or loopback TCP port.
 *
 * 日本語
 * ホスト側で動く、許可リスト限定・読み取り専用の依存取得ゲートウェイ HTTP サーバーを作る。
 * 呼び出し元がラウンドごとの Unix ドメインソケット（`v.sock_55` / `dg.sock`）またはループバックの
 * TCP ポートに bind する（この関数は listen しない）。
 * 【補足】戻り値は Node の http.Server に getStats()・routes・allowedHosts を追加したもの。
 * token はゲストに渡す認証用の値、nonce は `/__health` が返す値で、ゲストが「正しいラウンドの
 * ゲートウェイにつながっているか」を確かめるのに使う。
 */
export function createDependencyGateway({
  token,
  nonce,
  tokenFile = null,
  mirrors = DEFAULT_ALLOWED_MIRRORS,
  allowedHosts: extraAllowedHosts = [],
  allowedPorts = null,
  allowInsecureHttp = false,
  // Strictly for in-process loopback test fixtures; never exposed via CLI or env.
  // （訳）同一プロセス内のループバック用テストフィクスチャ専用。CLI や環境変数からは決して有効化できない。
  unsafeDisableIpGuardForTest = false,
  resolveHost = (h) => dnsLookup(h, { all: true, verbatim: true }),
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
} = {}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('dependency gateway requires a non-empty token');
  }
  if (typeof nonce !== 'string' || !nonce.trim()) {
    throw new Error('dependency gateway requires a non-empty nonce');
  }
  for (const [label, val] of [
    ['maxConnections', maxConnections],
    ['maxRequests', maxRequests],
    ['maxResponseBytes', maxResponseBytes],
    ['maxTotalBytes', maxTotalBytes],
    ['requestTimeoutMs', requestTimeoutMs],
    ['idleTimeoutMs', idleTimeoutMs],
  ]) {
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new Error(`${label} must be a positive safe integer`);
    }
  }
  if (
    !Number.isSafeInteger(maxRedirects) ||
    maxRedirects < 0 ||
    maxRedirects > 10
  ) {
    throw new Error('maxRedirects must be an integer in 0..10');
  }

  const { normalizedMirrors, allowedHosts } = normalizeMirrorsConfig(
    mirrors,
    extraAllowedHosts,
    { allowInsecureHttp },
  );
  const portSet = new Set(
    allowedPorts ?? (allowInsecureHttp ? [443, 80] : [443]),
  );
  if (allowInsecureHttp) {
    for (const m of normalizedMirrors.values()) {
      const p = new URL(m.origin);
      const port = p.port ? Number(p.port) : p.protocol === 'https:' ? 443 : 80;
      portSet.add(port);
    }
  }

  const stats = {
    acceptedRequests: 0,
    bytesTransferred: 0,
    rejectedMethod: 0,
    rejectedAuth: 0,
    rejectedRevoked: 0,
    rejectedHost: 0,
    rejectedPort: 0,
    rejectedProtocol: 0,
    rejectedIp: 0,
    rejectedRedirect: 0,
    rejectedBudget: 0,
    upstreamErrors: 0,
    policyEvents: [],
  };
  let activeConnections = 0;
  let totalRequests = 0;

  // 【補足】拒否などのポリシーイベントを最大 MAX_POLICY_EVENTS 件まで記録する（無制限に溜めない）。
  const recordPolicy = (category, detail) => {
    if (stats.policyEvents.length < MAX_POLICY_EVENTS) {
      stats.policyEvents.push({ category, detail });
    }
  };

  const sendText = (res, status, text) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`${text}\n`);
  };

  // 【補足】上流への転送本体。step() が 1 ホップ分の処理で、リダイレクトを受けたら次の URL で
  // step() を再帰的に呼ぶ（ホップごとに検証をやり直す）。1 ホップの流れ:
  //   1. トークン失効と全体の期限（deadlineAt）を確認。
  //   2. validateTargetUrl() で URL を許可リスト照合。
  //   3. resolveAndValidateHost() で DNS 解決と IP 検査。
  //   4. 許可ヘッダーだけを付け、検証済み IP に固定（pinnedLookup）して上流へリクエスト。
  //   5. 3xx なら Location を次ホップとして step()。それ以外はサイズ上限を見ながらゲストへ中継。
  // settled フラグで finish()（同時接続数の減算など）が 1 回だけ実行されるようにしている。
  const forwardWithValidation = (req, res, initialUrl, method, deadlineAt) => {
    let activeUpReq = null;
    let activeTotalTimer = null;
    let settled = false;
    let responseBytes = 0;

    const clearTimer = () => {
      if (activeTotalTimer !== null) {
        clearTimeout(activeTotalTimer);
        activeTotalTimer = null;
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      activeConnections = Math.max(0, activeConnections - 1);
    };

    const abortUpstream = () => {
      if (activeUpReq && !activeUpReq.destroyed) {
        activeUpReq.destroy();
      }
    };

    req.on('aborted', () => {
      abortUpstream();
      finish();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        abortUpstream();
      }
      finish();
    });

    const step = async (targetUrlStr, hopCount) => {
      if (settled || req.destroyed || res.destroyed) return;
      if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
        stats.rejectedRevoked += 1;
        recordPolicy('revoked', 'token-revoked-mid-redirect');
        sendText(res, 403, 'dependency gateway token revoked');
        finish();
        return;
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        stats.upstreamErrors += 1;
        sendText(res, 504, 'dependency gateway request deadline exceeded');
        finish();
        return;
      }

      const urlCheck = validateTargetUrl(targetUrlStr, {
        allowedHosts,
        allowedPorts: portSet,
        allowInsecureHttp,
      });
      if (!urlCheck.ok) {
        if (urlCheck.category === 'protocol') stats.rejectedProtocol += 1;
        else if (urlCheck.category === 'port') stats.rejectedPort += 1;
        else stats.rejectedHost += 1;
        if (hopCount > 0) stats.rejectedRedirect += 1;
        recordPolicy(urlCheck.category, urlCheck.reason);
        sendText(res, 403, `blocked dependency target: ${urlCheck.reason}`);
        finish();
        return;
      }

      const dnsCheck = await resolveAndValidateHost(urlCheck.hostname, {
        resolveHost,
        unsafeDisableIpGuardForTest,
      });
      if (settled || req.destroyed || res.destroyed) return;
      if (!dnsCheck.ok) {
        if (dnsCheck.category === 'ip') {
          stats.rejectedIp += 1;
          if (hopCount > 0) stats.rejectedRedirect += 1;
          recordPolicy('ip', dnsCheck.reason);
          sendText(res, 403, `blocked dependency IP: ${dnsCheck.reason}`);
        } else {
          stats.upstreamErrors += 1;
          recordPolicy('upstream', dnsCheck.reason);
          sendText(
            res,
            502,
            `dependency upstream resolution failed: ${dnsCheck.reason}`,
          );
        }
        finish();
        return;
      }

      const forwardHeaders = { host: urlCheck.url.host };
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (SAFE_FORWARD_REQUEST_HEADERS.has(lk) && v !== undefined) {
          forwardHeaders[lk] = v;
        }
      }

      const transport = urlCheck.protocol === 'https:' ? https : http;
      // 【補足】Node の http(s).request に渡す独自 DNS 解決関数。どのホスト名を聞かれても
      // 検証済みの pinnedAddress を返す。options.all の有無で戻り値の形が違う Node の lookup 仕様に合わせている。
      // TLS の servername にはホスト名を指定するので、証明書検証は本来のホスト名で行われる。
      const pinnedLookup = (_host, options, cb) => {
        const callback = typeof options === 'function' ? options : cb;
        const opts =
          typeof options === 'object' && options !== null ? options : {};
        if (opts.all) {
          callback(null, [
            {
              address: dnsCheck.pinnedAddress,
              family: dnsCheck.pinnedFamily,
            },
          ]);
        } else {
          callback(null, dnsCheck.pinnedAddress, dnsCheck.pinnedFamily);
        }
      };

      const requestOpts = {
        agent: false,
        protocol: urlCheck.protocol,
        hostname: urlCheck.hostname,
        port: urlCheck.port,
        path: `${urlCheck.url.pathname}${urlCheck.url.search}`,
        method,
        headers: forwardHeaders,
        lookup: pinnedLookup,
        timeout: Math.min(idleTimeoutMs, Math.max(1, deadlineAt - Date.now())),
        ...(urlCheck.protocol === 'https:'
          ? { servername: urlCheck.hostname, rejectUnauthorized: true }
          : {}),
      };

      clearTimer();
      activeTotalTimer = setTimeout(
        () => {
          abortUpstream();
          stats.upstreamErrors += 1;
          sendText(res, 504, 'dependency gateway request timed out');
          finish();
        },
        Math.max(1, deadlineAt - Date.now()),
      );

      // 【補足】hopAbandoned: このホップを意図的に打ち切った（リダイレクトや上限超過）ことを示す。
      // destroy() 後に飛んでくる error/timeout イベントを、本物のエラーとして二重処理しないために使う。
      let hopAbandoned = false;
      const upReq = transport.request(requestOpts, (upRes) => {
        const statusCode = upRes.statusCode ?? 502;
        if (REDIRECT_STATUSES.has(statusCode) && upRes.headers.location) {
          clearTimer();
          hopAbandoned = true;
          upReq.destroy();
          if (hopCount >= maxRedirects) {
            stats.rejectedRedirect += 1;
            recordPolicy('redirect', `too-many-redirects:${maxRedirects}`);
            sendText(
              res,
              403,
              'blocked dependency redirect: maxRedirects exceeded',
            );
            finish();
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(upRes.headers.location, urlCheck.url).toString();
          } catch {
            stats.rejectedRedirect += 1;
            recordPolicy('redirect', 'invalid-redirect-location');
            sendText(res, 403, 'blocked dependency redirect: invalid Location');
            finish();
            return;
          }
          step(nextUrl, hopCount + 1);
          return;
        }

        const declaredLen = Number(upRes.headers['content-length']);
        if (
          Number.isFinite(declaredLen) &&
          declaredLen > 0 &&
          (declaredLen > maxResponseBytes ||
            stats.bytesTransferred + declaredLen > maxTotalBytes)
        ) {
          clearTimer();
          hopAbandoned = true;
          upReq.destroy();
          stats.rejectedBudget += 1;
          recordPolicy(
            'budget',
            `content-length-exceeds-budget:${declaredLen}`,
          );
          sendText(res, 413, 'dependency response exceeds byte budget');
          finish();
          return;
        }

        // 【補足】`Connection` ヘッダーに列挙されたヘッダーも hop-by-hop 扱い（HTTP/1.1 の仕様）なので除外対象に加える。
        const dynamicHop = new Set(HOP_BY_HOP_RESPONSE_HEADERS);
        const connHdr = upRes.headers.connection;
        if (typeof connHdr === 'string') {
          for (const tokenName of connHdr.split(',')) {
            const trimmed = tokenName.trim().toLowerCase();
            if (trimmed) dynamicHop.add(trimmed);
          }
        }
        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (!dynamicHop.has(k.toLowerCase()) && v !== undefined) {
            outHeaders[k] = v;
          }
        }
        stats.acceptedRequests += 1;
        res.writeHead(statusCode, outHeaders);

        upRes.on('data', (chunk) => {
          responseBytes += chunk.length;
          stats.bytesTransferred += chunk.length;
          if (
            responseBytes > maxResponseBytes ||
            stats.bytesTransferred > maxTotalBytes
          ) {
            clearTimer();
            hopAbandoned = true;
            stats.rejectedBudget += 1;
            recordPolicy('budget', 'stream-byte-budget-exceeded');
            upReq.destroy();
            res.destroy();
            finish();
            return;
          }
          // 【補足】ゲスト側の書き込みが詰まったら上流の読み取りを一時停止する（バックプレッシャー）。
          if (!res.write(chunk)) {
            upRes.pause();
            res.once('drain', () => upRes.resume());
          }
        });
        upRes.on('end', () => {
          clearTimer();
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          finish();
        });
        upRes.on('error', () => {
          if (hopAbandoned || settled) return;
          clearTimer();
          stats.upstreamErrors += 1;
          if (!res.headersSent) {
            sendText(res, 502, 'dependency upstream stream error');
          } else if (!res.destroyed) {
            res.destroy();
          }
          finish();
        });
      });

      activeUpReq = upReq;
      upReq.on('timeout', () => {
        if (hopAbandoned || settled) return;
        clearTimer();
        hopAbandoned = true;
        upReq.destroy();
        stats.upstreamErrors += 1;
        if (!res.headersSent) {
          sendText(res, 504, 'dependency upstream idle timeout');
        }
        finish();
      });
      upReq.on('error', (error) => {
        if (hopAbandoned || settled) return;
        clearTimer();
        stats.upstreamErrors += 1;
        recordPolicy(
          'upstream',
          `connect-error:${error.code ?? error.message}`,
        );
        if (!res.headersSent) {
          sendText(
            res,
            502,
            `dependency upstream error: ${error.code ?? error.message}`,
          );
        }
        finish();
      });
      upReq.end();
    };

    step(initialUrl, 0);
  };

  // 【補足】リクエスト受付。以下の番号付きコメントの順に検査し、すべて通ったものだけ転送する。
  const server = http.createServer((req, res) => {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '/';

    // 1. Health probe (no outbound network, echoes per-round nonce).
    // （訳）1. ヘルスチェック（外部通信なし。ラウンドごとの nonce をそのまま返す）。
    if (method === 'GET' && rawUrl === '/__health') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(nonce);
      return;
    }

    // 2. Host tokenFile revocation check (fail-closed).
    // （訳）2. ホストの tokenFile による失効チェック（失効していれば拒否 = fail-closed）。
    if (tokenFile !== null && isTokenFileRevoked(tokenFile)) {
      stats.rejectedRevoked += 1;
      recordPolicy('revoked', 'token-revoked');
      sendText(res, 403, 'dependency gateway token revoked');
      return;
    }

    // 3. Read-only methods only, with no request body.
    // （訳）3. 読み取り系メソッドのみ許可し、リクエストボディも禁止する。
    if (method !== 'GET' && method !== 'HEAD') {
      stats.rejectedMethod += 1;
      recordPolicy('method', `disallowed-method:${method}`);
      sendText(res, 405, `only GET and HEAD are allowed (got ${method})`);
      return;
    }
    const reqContentLength = req.headers['content-length'];
    if (
      req.headers['transfer-encoding'] !== undefined ||
      (reqContentLength !== undefined &&
        String(reqContentLength).trim() !== '0')
    ) {
      stats.rejectedMethod += 1;
      recordPolicy('method', 'request-body-disallowed-on-read-only');
      sendText(res, 400, 'request body is not allowed on GET/HEAD');
      return;
    }

    // 4. Resolve either path-tokenized mirror route `/t/<token>/<route>/<path>`
    //    or header-authenticated allowlisted absolute URL.
    // （訳）4. パスにトークンを含むミラールート `/t/<token>/<route>/<path>`、または
    //    ヘッダーで認証された許可リスト内の絶対 URL（プロキシ形式）のどちらかとして転送先を決める。
    // 【補足】例: `/t/abc123/npm/lodash?x=1` → token=abc123, route=npm, subpath=`/lodash?x=1`。
    let targetUrl = null;
    if (rawUrl.startsWith('/t/')) {
      const rest = rawUrl.slice(3);
      const slash1 = rest.indexOf('/');
      if (slash1 <= 0) {
        stats.rejectedAuth += 1;
        sendText(res, 401, 'malformed path token route');
        return;
      }
      const pathToken = rest.slice(0, slash1);
      if (!timingSafeTokenEquals(pathToken, token)) {
        stats.rejectedAuth += 1;
        recordPolicy('auth', 'invalid-path-token');
        sendText(res, 401, 'unauthorized dependency gateway token');
        return;
      }
      const afterToken = rest.slice(slash1 + 1);
      const slash2 = afterToken.indexOf('/');
      const qIdx = afterToken.indexOf('?');
      let routeName;
      let subpath;
      if (slash2 === -1 && qIdx === -1) {
        routeName = afterToken;
        subpath = '/';
      } else if (slash2 !== -1 && (qIdx === -1 || slash2 < qIdx)) {
        routeName = afterToken.slice(0, slash2);
        subpath = afterToken.slice(slash2);
      } else {
        routeName = afterToken.slice(0, qIdx);
        subpath = `/${afterToken.slice(qIdx)}`;
      }
      const mirror = normalizedMirrors.get(routeName);
      if (!mirror) {
        stats.rejectedHost += 1;
        recordPolicy('host', `unknown-mirror-route:${routeName}`);
        sendText(res, 403, `unknown dependency mirror route: ${routeName}`);
        return;
      }
      targetUrl = buildMirrorTargetUrl(mirror, subpath);
      if (!targetUrl) {
        stats.rejectedHost += 1;
        recordPolicy('host', 'unsafe-mirror-subpath');
        sendText(res, 403, 'unsafe dependency mirror path');
        return;
      }
    } else if (/^https?:\/\//i.test(rawUrl)) {
      const hdrToken = extractHeaderToken(req);
      if (!timingSafeTokenEquals(hdrToken, token)) {
        stats.rejectedAuth += 1;
        recordPolicy('auth', 'invalid-header-token');
        sendText(res, 401, 'unauthorized dependency gateway token');
        return;
      }
      targetUrl = rawUrl;
    } else {
      stats.rejectedAuth += 1;
      sendText(
        res,
        401,
        'expected /__health, /t/<token>/<route>/<path>, or authenticated allowlisted URL',
      );
      return;
    }

    // 5. Enforce concurrency, request count, and total byte budgets.
    // （訳）5. 同時接続数・リクエスト総数・合計バイト数の上限を適用する。
    if (
      activeConnections >= maxConnections ||
      totalRequests >= maxRequests ||
      stats.bytesTransferred >= maxTotalBytes
    ) {
      stats.rejectedBudget += 1;
      recordPolicy('budget', 'request-or-connection-budget-exceeded');
      sendText(res, 429, 'dependency gateway budget exceeded');
      return;
    }

    activeConnections += 1;
    totalRequests += 1;
    forwardWithValidation(
      req,
      res,
      targetUrl,
      method,
      Date.now() + requestTimeoutMs,
    );
  });

  // Explicitly refuse HTTP CONNECT tunneling (arbitrary TCP tunnel).
  // （訳）HTTP CONNECT によるトンネル（任意の TCP トンネル）を明示的に拒否する。
  // 【補足】CONNECT は通常の request ハンドラーには来ず 'connect' イベントになるため、別途拒否が必要。
  server.on('connect', (_req, clientSocket) => {
    stats.rejectedMethod += 1;
    recordPolicy('method', 'connect-tunnel-refused');
    try {
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nHTTP CONNECT tunneling is forbidden\n',
      );
    } catch {
      // Ignore write error on half-closed client socket.
      // （訳）半クローズ状態のクライアントソケットへの書き込みエラーは無視する。
    }
    clientSocket.destroy();
  });

  // Explicitly refuse HTTP Upgrade (e.g. WebSocket tunneling).
  // （訳）HTTP Upgrade（例: WebSocket によるトンネル）を明示的に拒否する。
  server.on('upgrade', (_req, clientSocket) => {
    stats.rejectedMethod += 1;
    recordPolicy('method', 'upgrade-tunnel-refused');
    try {
      clientSocket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nHTTP Upgrade is forbidden\n',
      );
    } catch {
      // Ignore write error on half-closed client socket.
      // （訳）半クローズ状態のクライアントソケットへの書き込みエラーは無視する。
    }
    clientSocket.destroy();
  });

  // 【補足】ヘッダー受信のタイムアウト（Slowloris 型の遅延攻撃対策）と keep-alive の待機時間。
  server.headersTimeout = Math.min(idleTimeoutMs, 15_000);
  server.keepAliveTimeout = 5_000;

  server.getStats = () => ({
    ...stats,
    policyEvents: stats.policyEvents.map((e) => ({ ...e })),
  });
  server.routes = [...normalizedMirrors.keys()];
  server.allowedHosts = [...allowedHosts];
  return server;
}

// 【補足】CLI 引数の解析。対応オプション: --listen, --socket, --token-file, --npm-mirror,
// --allow-host（複数可）, --max-requests。不明な引数や値の欠落は例外。テストからも直接呼ばれる。
export function parseDepGatewayArgs(argv) {
  const opts = {
    listen: '127.0.0.1',
    socketPath: null,
    tokenFile: null,
    npmMirror: null,
    allowedHosts: [],
    maxConnections: DEFAULT_MAX_CONNECTIONS,
    maxRequests: DEFAULT_MAX_REQUESTS,
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
  };
  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val === '' || val.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--listen') {
      opts.listen = take(arg, i);
      i += 1;
    } else if (arg === '--socket') {
      opts.socketPath = take(arg, i);
      i += 1;
    } else if (arg === '--token-file') {
      opts.tokenFile = take(arg, i);
      i += 1;
    } else if (arg === '--npm-mirror') {
      opts.npmMirror = take(arg, i);
      i += 1;
    } else if (arg === '--allow-host') {
      opts.allowedHosts.push(take(arg, i));
      i += 1;
    } else if (arg === '--max-requests') {
      const raw = take(arg, i);
      if (!/^[1-9]\d*$/.test(raw)) {
        throw new Error('--max-requests must be a positive integer');
      }
      opts.maxRequests = Number(raw);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

// 【補足】CLI エントリーポイント。トークンと nonce を乱数で生成してゲートウェイを起動し、
// 接続情報（socketPath または host/port、token、nonce、routes）を JSON 1 行で stdout に出力する。
// 親プロセスはこの JSON を読み取ってゲストへ渡す想定【推測】。SIGINT/SIGTERM で停止する。
function main(argv) {
  let opts;
  try {
    opts = parseDepGatewayArgs(argv);
  } catch (error) {
    process.stderr.write(`verify-pr dep-gateway: ${error.message}\n`);
    process.exit(2);
  }
  const token = randomBytes(24).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const mirrors = { ...DEFAULT_ALLOWED_MIRRORS };
  if (opts.npmMirror) {
    const parsed = new URL(opts.npmMirror);
    mirrors.npm = {
      baseUrl: opts.npmMirror,
      allowedHosts: [parsed.hostname, ...opts.allowedHosts],
    };
  }
  const server = createDependencyGateway({
    token,
    nonce,
    tokenFile: opts.tokenFile,
    mirrors,
    allowedHosts: opts.allowedHosts,
    maxConnections: opts.maxConnections,
    maxRequests: opts.maxRequests,
    maxResponseBytes: opts.maxResponseBytes,
    maxTotalBytes: opts.maxTotalBytes,
  });
  const target = opts.socketPath ?? { host: opts.listen, port: 0 };
  server.listen(target, () => {
    const addr = server.address();
    const out = opts.socketPath
      ? { socketPath: opts.socketPath, token, nonce, routes: server.routes }
      : {
          host: addr.address,
          port: addr.port,
          token,
          nonce,
          routes: server.routes,
        };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}

// 【補足】直接実行されたときだけ main() を呼ぶ（import 時は実行しない）。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2));
}
