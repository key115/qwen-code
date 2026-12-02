/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP フックの送信先が、プライベートネットワークや
// クラウドのメタデータエンドポイントでないかを判定する SSRF（Server-Side Request Forgery、
// サーバー側リクエスト偽造）対策のユーティリティ群。
// 呼び出し元: httpHookRunner.ts（リクエスト直前の DNS 解決結果の検証）、
// urlValidator.ts（設定された URL のホスト名検証）。どちらも isBlockedAddress /
// isMetadataAddress を使う。ssrfGuardedLookup は基準コミット時点で本番コードからの呼び出しが
// 見当たらない（テスト・将来用）【推測】。

import { isIP } from 'net';
import * as dns from 'dns';

/**
 * SSRF guard for HTTP hooks.
 *
 * Aligned with Claude Code's ssrfGuard.ts behavior.
 *
 * Blocks private, link-local, and other non-routable address ranges to prevent
 * project-configured HTTP hooks from reaching cloud metadata endpoints
 * (169.254.169.254) or internal infrastructure.
 *
 * Loopback (127.0.0.0/8, ::1) is intentionally ALLOWED — local dev policy
 * servers are a primary HTTP hook use case.
 *
 * NOTE: Node.js native `fetch` does not support a custom `lookup` option
 * (unlike axios). This module performs DNS validation before the request.
 * There is a small race window between validation and connection where a
 * sophisticated DNS rebinding attack could occur. For most threat models
 * this is acceptable. For higher security, use a proxy or switch to axios.
 *
 * 日本語
 * HTTP フック用の SSRF ガード。
 *
 * Claude Code の ssrfGuard.ts の挙動に合わせている。
 *
 * プロジェクト設定の HTTP フックがクラウドのメタデータエンドポイント（169.254.169.254）や
 * 内部インフラに到達するのを防ぐため、プライベート、リンクローカル、その他の
 * ルーティング不能なアドレス範囲をブロックする。
 *
 * ループバック（127.0.0.0/8、::1）は意図的に「許可」している — ローカル開発用のポリシーサーバーは
 * HTTP フックの主要なユースケースだからである。
 *
 * 注意: Node.js ネイティブの `fetch` は（axios と違い）独自の `lookup` オプションをサポートしない。
 * そのためこのモジュールはリクエストの前に DNS 検証を行う。検証と接続の間にはわずかな競合の
 * 時間窓があり、巧妙な DNS リバインディング攻撃（DNS rebinding）が起こり得る。ほとんどの
 * 脅威モデルではこれは許容範囲である。より高い安全性が必要ならプロキシを使うか axios に切り替えること。
 *
 * 【補足】DNS リバインディング: 検証時には安全な IP を返し、接続時には内部 IP を返すよう
 * DNS 応答を切り替える攻撃。検証と接続で別々に名前解決するために生じる。
 */

/**
 * Returns true if the address is in a range that HTTP hooks should not reach.
 *
 * Blocked IPv4:
 *   0.0.0.0/8        "this" network
 *   10.0.0.0/8       private
 *   100.64.0.0/10    shared address space / CGNAT (some cloud metadata, e.g. Alibaba 100.100.100.200)
 *   169.254.0.0/16   link-local (cloud metadata)
 *   172.16.0.0/12    private
 *   192.168.0.0/16   private
 *
 * Blocked IPv6:
 *   ::               unspecified
 *   fc00::/7         unique local
 *   fe80::/10        link-local
 *   ::ffff:<v4>      mapped IPv4 in a blocked range
 *
 * Allowed (returns false):
 *   127.0.0.0/8      loopback (local dev hooks)
 *   ::1              loopback
 *   everything else
 *
 * 日本語
 * HTTP フックが到達すべきでない範囲のアドレスなら true を返す。
 *
 * ブロックする IPv4:
 *   0.0.0.0/8        「この」ネットワーク
 *   10.0.0.0/8       プライベート
 *   100.64.0.0/10    共有アドレス空間 / CGNAT（一部のクラウドメタデータ。例: Alibaba の 100.100.100.200）
 *   169.254.0.0/16   リンクローカル（クラウドメタデータ）
 *   172.16.0.0/12    プライベート
 *   192.168.0.0/16   プライベート
 *
 * ブロックする IPv6:
 *   ::               未指定アドレス
 *   fc00::/7         ユニークローカル
 *   fe80::/10        リンクローカル
 *   ::ffff:<v4>      ブロック対象範囲の IPv4 を埋め込んだ IPv4 射影アドレス
 *
 * 許可（false を返す）:
 *   127.0.0.0/8      ループバック（ローカル開発用フック）
 *   ::1              ループバック
 *   それ以外すべて
 *
 * 【補足】この判定は設定 `security.allowPrivateNetworkHooks` で緩和され得る（呼び出し側で
 * スキップされる）。常に適用されるメタデータ判定は isMetadataAddress() が別に担う。
 * isIP() は IP リテラルでなければ 0、IPv4 なら 4、IPv6 なら 6 を返す。
 */
export function isBlockedAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) {
    return isBlockedV4(address);
  }
  if (v === 6) {
    return isBlockedV6(address);
  }
  // Not a valid IP literal — let the real DNS path handle it
  // 有効な IP リテラルではない — 実際の DNS 解決側の経路に任せる
  return false;
}

/**
 * Cloud metadata endpoint IPs that must remain blocked in EVERY
 * configuration — including when `security.allowPrivateNetworkHooks`
 * relaxes the general private/CGNAT range checks.
 *   169.254.169.254  AWS / GCP / Azure / most clouds
 *   100.100.100.200  Alibaba Cloud (lives inside the CGNAT range)
 *
 * 日本語
 * どの設定でも — `security.allowPrivateNetworkHooks` が一般的なプライベート/CGNAT 範囲の
 * チェックを緩和している場合も含めて — ブロックされ続けなければならないクラウドメタデータ
 * エンドポイントの IP。
 *   169.254.169.254  AWS / GCP / Azure / ほとんどのクラウド
 *   100.100.100.200  Alibaba Cloud（CGNAT 範囲の中にある）
 * 【補足】メタデータエンドポイントはクラウドの一時認証情報を返し得るため、到達されると
 * 重大な情報漏えいにつながる。
 */
const METADATA_IPS = new Set(['169.254.169.254', '100.100.100.200']);

/**
 * Returns true if the address is a cloud metadata endpoint IP, in any
 * serialized form — plain IPv4, or IPv4-mapped IPv6 such as
 * `::ffff:169.254.169.254` / `::ffff:a9fe:a9fe`. Unlike
 * `isBlockedAddress`, this check is never relaxed by opt-in settings.
 *
 * 日本語
 * アドレスがクラウドメタデータエンドポイントの IP なら、表記形式を問わず true を返す —
 * 素の IPv4、または `::ffff:169.254.169.254` / `::ffff:a9fe:a9fe` のような IPv4 射影 IPv6。
 * `isBlockedAddress` と違い、このチェックはオプトイン設定で緩和されることがない。
 * 【補足】IPv6 表記を経由した回避（同じ宛先を別表記で書く）を防ぐため、射影 IPv4 を取り出して比較する。
 */
export function isMetadataAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) {
    return METADATA_IPS.has(address);
  }
  if (v === 6) {
    const mappedV4 = extractMappedIPv4(address.toLowerCase());
    return mappedV4 !== null && METADATA_IPS.has(mappedV4);
  }
  // Not a valid IP literal
  // 有効な IP リテラルではない
  return false;
}

// 【補足】IPv4 アドレス（ドット区切り 4 オクテット）がブロック対象か判定する。
// 形式が不正な場合は false（ブロックしない）を返すが、事前に isIP() で検証済みの値が渡される前提。
function isBlockedV4(address: string): boolean {
  const parts = address.split('.').map(Number);
  const [a, b] = parts;
  if (
    parts.length !== 4 ||
    a === undefined ||
    b === undefined ||
    parts.some((n) => Number.isNaN(n))
  ) {
    return false;
  }

  // Loopback explicitly allowed
  // ループバックは明示的に許可する
  if (a === 127) return false;

  // 0.0.0.0/8
  if (a === 0) return true;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 169.254.0.0/16 — link-local, cloud metadata
  // 169.254.0.0/16 — リンクローカル、クラウドメタデータ
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 100.64.0.0/10 — shared address space (RFC 6598, CGNAT)
  // 100.64.0.0/10 — 共有アドレス空間（RFC 6598、キャリアグレード NAT）
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;

  return false;
}

function isBlockedV6(address: string): boolean {
  const lower = address.toLowerCase();

  // ::1 loopback explicitly allowed
  // ::1 ループバックは明示的に許可する
  if (lower === '::1') return false;

  // :: unspecified
  // :: 未指定アドレス
  if (lower === '::') return true;

  // IPv4-mapped IPv6 (0:0:0:0:0:ffff:X:Y in any representation).
  // Extract the embedded IPv4 address and delegate to the v4 check.
  //
  // 日本語
  // IPv4 射影 IPv6（どの表記でも 0:0:0:0:0:ffff:X:Y）。
  // 埋め込まれた IPv4 アドレスを取り出し、IPv4 用のチェックに委ねる。
  const mappedV4 = extractMappedIPv4(lower);
  if (mappedV4 !== null) {
    return isBlockedV4(mappedV4);
  }

  // fc00::/7 — unique local addresses (fc00:: through fdff::)
  // fc00::/7 — ユニークローカルアドレス（fc00:: から fdff:: まで）
  if (lower.startsWith('fc') || lower.startsWith('fd')) {
    return true;
  }

  // fe80::/10 — link-local. The /10 means fe80 through febf.
  // fe80::/10 — リンクローカル。/10 は fe80 から febf までを意味する。
  // 【補足】先頭の 16 ビット区切り（hextet）を文字列の辞書順で比較している。4 桁の 16 進なら
  // 数値比較と一致する。
  const firstHextet = lower.split(':')[0];
  if (
    firstHextet &&
    firstHextet.length >= 3 &&
    firstHextet >= 'fe80' &&
    firstHextet <= 'febf'
  ) {
    return true;
  }

  return false;
}

/**
 * Expand `::` and optional trailing dotted-decimal so an IPv6 address is
 * represented as exactly 8 hex groups. Returns null if expansion is not
 * well-formed.
 *
 * 日本語
 * `::` と、末尾にある任意のドット 10 進表記を展開し、IPv6 アドレスをちょうど 8 個の
 * 16 進グループで表す。展開結果が正しい形でなければ null を返す。
 * 【補足】例: "::ffff:169.254.169.254" → [0,0,0,0,0,0xffff,0xa9fe,0xa9fe]。
 */
function expandIPv6Groups(addr: string): number[] | null {
  // Handle trailing dotted-decimal IPv4 (e.g. ::ffff:169.254.169.254).
  // 末尾のドット 10 進表記の IPv4（例: ::ffff:169.254.169.254）を処理する。
  // 【補足】4 オクテットを 16 ビット 2 個に詰め直す（`<< 8` で上位バイトへシフトし `|` で結合）。
  // `octets[0]!` の `!` は非 null アサーション（undefined ではないとコンパイラに伝える。実行時の効果は無い）。
  let tailHextets: number[] = [];
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = addr.slice(lastColon + 1);
    addr = addr.slice(0, lastColon);
    const octets = v4.split('.').map(Number);
    if (
      octets.length !== 4 ||
      octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    ) {
      return null;
    }
    tailHextets = [
      (octets[0]! << 8) | octets[1]!,
      (octets[2]! << 8) | octets[3]!,
    ];
  }

  // Expand `::` (at most one) into the right number of zero groups.
  // `::`（最大 1 個）を、必要な個数のゼログループに展開する。
  const dbl = addr.indexOf('::');
  let head: string[];
  let tail: string[];
  if (dbl === -1) {
    head = addr.split(':');
    tail = [];
  } else {
    const headStr = addr.slice(0, dbl);
    const tailStr = addr.slice(dbl + 2);
    head = headStr === '' ? [] : headStr.split(':');
    tail = tailStr === '' ? [] : tailStr.split(':');
  }

  const target = 8 - tailHextets.length;
  const fill = target - head.length - tail.length;
  if (fill < 0) return null;

  const hex = [...head, ...new Array<string>(fill).fill('0'), ...tail];
  const nums = hex.map((h) => parseInt(h, 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  nums.push(...tailHextets);
  return nums.length === 8 ? nums : null;
}

/**
 * Extract the embedded IPv4 address from an IPv4-mapped IPv6 address
 * (0:0:0:0:0:ffff:X:Y) in any valid representation.
 *
 * 日本語
 * IPv4 射影 IPv6 アドレス（0:0:0:0:0:ffff:X:Y）から、有効な任意の表記について、
 * 埋め込まれた IPv4 アドレスを取り出す。射影アドレスでなければ null を返す。
 */
function extractMappedIPv4(addr: string): string | null {
  const g = expandIPv6Groups(addr);
  if (!g) return null;
  // IPv4-mapped: first 80 bits zero, next 16 bits ffff, last 32 bits = IPv4
  // IPv4 射影: 先頭 80 ビットが 0、次の 16 ビットが ffff、最後の 32 ビットが IPv4
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const hi = g[6]!;
    const lo = g[7]!;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return null;
}

/**
 * A dns.lookup-compatible function that resolves a hostname and rejects
 * addresses in blocked ranges. Used as a custom lookup to validate the
 * resolved IP before connecting.
 *
 * 日本語
 * dns.lookup と互換のシグネチャを持つ関数で、ホスト名を解決し、ブロック対象範囲のアドレスを
 * 拒否する。接続前に解決済み IP を検証するためのカスタム lookup として使う。
 * 【補足】Node.js の旧来のコールバック形式（第 1 引数がエラー、以降が結果）に従う。
 * options.all が true なら全アドレスの配列、そうでなければ先頭 1 件を返す。
 * DNS が複数の IP を返した場合、1 つでもブロック対象があれば全体を拒否する。
 */
export function ssrfGuardedLookup(
  hostname: string,
  options: { all?: boolean },
  callback: (
    err: Error | null,
    address: string | Array<{ address: string; family: number }>,
    family?: number,
  ) => void,
): void {
  const wantsAll = 'all' in options && options.all === true;

  // If hostname is already an IP literal, validate it directly.
  // ホスト名が既に IP リテラルなら、そのまま直接検証する。
  const ipVersion = isIP(hostname);
  if (ipVersion !== 0) {
    if (isBlockedAddress(hostname)) {
      callback(ssrfError(hostname, hostname), '');
      return;
    }
    const family = ipVersion === 6 ? 6 : 4;
    if (wantsAll) {
      callback(null, [{ address: hostname, family }]);
    } else {
      callback(null, hostname, family);
    }
    return;
  }

  // Resolve DNS and validate all returned IPs.
  // DNS を解決し、返されたすべての IP を検証する。
  // 【補足】dns.promises.lookup は Promise を返す非同期 API。then/catch で結果をコールバックへ橋渡しする。
  dns.promises
    .lookup(hostname, { all: true })
    .then((addresses) => {
      for (const { address } of addresses) {
        if (isBlockedAddress(address)) {
          callback(ssrfError(hostname, address), '');
          return;
        }
      }

      const first = addresses[0];
      if (!first) {
        callback(
          Object.assign(new Error(`ENOTFOUND ${hostname}`), {
            code: 'ENOTFOUND',
            hostname,
          }),
          '',
        );
        return;
      }

      const family = first.family === 6 ? 6 : 4;
      if (wantsAll) {
        callback(
          null,
          addresses.map((a) => ({
            address: a.address,
            family: a.family === 6 ? 6 : 4,
          })),
        );
      } else {
        callback(null, first.address, family);
      }
    })
    .catch((err) => {
      callback(err, '');
    });
}

// 【補足】SSRF ガードで拒否したことを表すエラーを作る。Object.assign で Error に code 等の
// プロパティを足し、Node.js 標準エラー（ErrnoException）と同じ形で扱えるようにしている。
function ssrfError(hostname: string, address: string): NodeJS.ErrnoException {
  const err = new Error(
    `HTTP hook blocked: ${hostname} resolves to ${address} (private/link-local address). Loopback (127.0.0.1, ::1) is allowed for local dev.`,
  );
  return Object.assign(err, {
    code: 'ERR_HTTP_HOOK_BLOCKED_ADDRESS',
    hostname,
    address,
  });
}
