/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` の `--hostname` 指定値を分類する純粋関数群。
// 「ループバック（127.0.0.0/8, ::1, localhost）か」「ワイルドカード（0.0.0.0 / ::）か」
// 「IPv4 射影ループバックか」を判定し、ホスト名を正規化・URL の authority 形式に整形する。
// ループバックかどうかでトークン認証の要否や Host ヘッダーの許可リストが変わるため、
// セキュリティ境界に直結する。主な利用元: run-qwen-serve.ts（起動時の認証要否判定）、
// auth.ts（Host ヘッダー許可リスト）、acp-http/index.ts、agent-host-relay.ts、server/self-origin.ts。

/**
 * The canonical `--hostname` values that are treated as loopback. Both the
 * runner (boot-time auth-required check) and the request middleware (Host
 * header allowlist) consult this; keeping the set in one place prevents the
 * two from drifting apart.
 *
 * IPv6 loopback is included so users who prefer `::1`/`[::1]` don't have to
 * configure a token. The complete IPv4 loopback range is handled separately
 * below.
 *
 * 日本語
 * ループバックとして扱う正規の `--hostname` 値。起動処理（起動時に認証必須かを判定）と
 * リクエストミドルウェア（Host ヘッダーの許可リスト）の両方がこれを参照する。集合を 1 か所に
 * まとめることで、両者の判定がずれていくのを防ぐ。
 *
 * `::1`/`[::1]` を好むユーザーがトークンを設定しなくて済むよう IPv6 ループバックも含める。
 * IPv4 ループバックの全範囲（127.0.0.0/8）は下の関数で別途扱う。
 */
export const LOOPBACK_BINDS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);

// 【補足】ドット区切り 4 オクテットで先頭が 127、残りが 0〜255 の数値なら IPv4 ループバック。
// 短縮表記（`127.1` 等）はここでは扱わず、canonicalHost() で正規化してから渡す前提。
function isIpv4Loopback(hostname: string): boolean {
  const octets = hostname.split('.');
  if (octets.length !== 4) return false;
  const [first, ...rest] = octets;
  return (
    first === '127' &&
    rest.every((octet) => {
      if (!/^\d+$/.test(octet)) return false;
      const value = Number(octet);
      return value >= 0 && value <= 255;
    })
  );
}

export function isLoopbackBind(hostname: string): boolean {
  // Lowercase the operator-supplied hostname so `--hostname Localhost`
  // / `--hostname LOCALHOST` are treated identically to `localhost`.
  // The Host-header allowlist (auth.ts) already lowercases the
  // request-side string before comparing; this aligns boot-time
  // detection with the runtime check so a valid loopback bind isn't
  // forced to require a token just because the operator typed a
  // capital. All entries in `LOOPBACK_BINDS` are already lowercase.
  //
  // 日本語
  // 運用者が指定したホスト名を小文字化し、`--hostname Localhost` や `--hostname LOCALHOST` を
  // `localhost` と同一に扱う。Host ヘッダー許可リスト（auth.ts）は比較前にリクエスト側の
  // 文字列を既に小文字化しているので、起動時の判定を実行時のチェックと一致させる。
  // これにより、運用者が大文字を打っただけで正当なループバックバインドがトークン必須に
  // なることを防ぐ。`LOOPBACK_BINDS` の要素はすべて既に小文字である。
  const normalized = hostname.toLowerCase();
  return LOOPBACK_BINDS.has(normalized) || isIpv4Loopback(normalized);
}

// 【補足】isLoopbackBind() と異なり `localhost` という名前は含めず、IP アドレス（::1 と
// 127.0.0.0/8）だけをループバックとみなす。ソケットの実アドレス（remoteAddress 等）の判定用。
export function isLoopbackAddress(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === '::1' || normalized === '[::1]' || isIpv4Loopback(normalized)
  );
}

/**
 * Canonicalize a `--hostname` spelling through the WHATWG host parser — the
 * same normalization Node applies at bind time — so inet_aton short forms
 * (`127.1`, `0`), IPv6 variants, and case classify the way the bound socket
 * behaves. Falls back to the trimmed lowercase spelling when the parse fails,
 * so callers keep the operator's exact text rather than losing it.
 *
 * 日本語
 * `--hostname` の表記を WHATWG のホストパーサー（Node がバインド時に行うのと同じ正規化）で
 * 正規形にする。これにより inet_aton 形式の短縮表記（`127.1`、`0`）、IPv6 の表記ゆれ、
 * 大文字小文字が、実際にバインドされるソケットの挙動どおりに分類される。パースに失敗した場合は
 * 前後空白を除いて小文字化した表記を返し、呼び出し元が運用者の入力を失わないようにする。
 * 【補足】例: `127.1` → `127.0.0.1`、`::1` → `[::1]`（IPv6 は角括弧付きで返る点に注意）。
 */
export function canonicalHost(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  const inner =
    trimmed.startsWith('[') && trimmed.endsWith(']')
      ? trimmed.slice(1, -1)
      : trimmed;
  try {
    return new URL(`http://${inner.includes(':') ? `[${inner}]` : inner}`)
      .hostname;
  } catch {
    return trimmed;
  }
}

/**
 * Is this `--hostname` spelling a wildcard bind (`0.0.0.0` / `::`)? The
 * spelling is canonicalized through the WHATWG URL parser before comparing —
 * the same normalization Node applies at bind time — so inet_aton short
 * forms (`0`, `0.0`), IPv6 zero variants (`::0`, `[::0]`, `0::`), and the
 * IPv4-mapped wildcard (`::ffff:0.0.0.0`) all classify as wildcard, matching
 * what the socket actually binds. A DNS name or an empty string never does.
 *
 * 日本語
 * この `--hostname` 表記はワイルドカードバインド（`0.0.0.0` / `::`）か？ 比較前に WHATWG URL
 * パーサーで正規化する（Node がバインド時に行うのと同じ正規化）ので、inet_aton 形式の短縮表記
 * （`0`、`0.0`）、IPv6 のゼロ表記ゆれ（`::0`、`[::0]`、`0::`）、IPv4 射影ワイルドカード
 * （`::ffff:0.0.0.0`）がすべてワイルドカードと判定され、ソケットの実際のバインドと一致する。
 * DNS 名や空文字列はワイルドカードにならない。
 */
export function isWildcardBind(hostname: string): boolean {
  const parsed = canonicalHost(hostname);
  const canonical =
    parsed.startsWith('[') && parsed.endsWith(']')
      ? parsed.slice(1, -1)
      : parsed;
  // `::ffff:0:0` is the WHATWG serialization of the IPv4-mapped wildcard
  // `::ffff:0.0.0.0`, which Node binds as a working wildcard.
  // `::ffff:0:0` は IPv4 射影ワイルドカード `::ffff:0.0.0.0` の WHATWG 直列化表記で、
  // Node はこれを有効なワイルドカードとしてバインドする。
  return (
    canonical === '0.0.0.0' || canonical === '::' || canonical === '::ffff:0:0'
  );
}

/**
 * Is this canonical host the IPv4-mapped loopback (`::ffff:127.0.0.0/8`)?
 * Node binds `--hostname ::ffff:127.0.0.1` as a loopback-only socket, but the
 * WHATWG serialization packs the embedded IPv4 into two hex groups
 * (`[::ffff:7f00:1]`), which matches neither `LOOPBACK_BINDS` nor the
 * dotted-quad `isIpv4Loopback` shape. Like `isWildcardBind`, this compares
 * the `canonicalHost` serialization, never the operator's raw spelling.
 *
 * 日本語
 * この正規化済みホストは IPv4 射影ループバック（`::ffff:127.0.0.0/8`）か？ Node は
 * `--hostname ::ffff:127.0.0.1` をループバック限定ソケットとしてバインドするが、WHATWG の直列化では
 * 埋め込まれた IPv4 が 2 つの 16 進グループに詰められる（`[::ffff:7f00:1]`）ため、
 * `LOOPBACK_BINDS` にもドット 4 区切りの `isIpv4Loopback` の形にも一致しない。
 * `isWildcardBind` と同様、運用者の生の表記ではなく `canonicalHost` の直列化結果を比較する。
 */
export function isIpv4MappedLoopback(canonical: string): boolean {
  const inner =
    canonical.startsWith('[') && canonical.endsWith(']')
      ? canonical.slice(1, -1)
      : canonical;
  const match = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(inner);
  if (!match) return false;
  // The embedded IPv4 lives in the two trailing groups; its first byte —
  // the high byte of the first group — is 127 for the whole loopback range.
  // 埋め込み IPv4 は末尾 2 グループにあり、その先頭バイト（1 つ目のグループの上位バイト）が
  // ループバック範囲全体で 127（0x7f）になる。
  return Number.parseInt(match[1], 16) >> 8 === 0x7f;
}

// 【補足】URL の authority 部（`host:port` の host）として使えるよう、IPv6 アドレス
// （コロンを含む）を角括弧で囲む。既に括弧付きならそのまま返す。
export function formatHostForAuthority(hostname: string): string {
  const normalized = hostname.toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    return normalized;
  }
  return normalized.includes(':') ? `[${normalized}]` : normalized;
}
