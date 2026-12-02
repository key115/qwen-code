/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー設定や環境変数（HTTPS_PROXY 等）で与えられたプロキシ URL を
// undici（Node.js の HTTP クライアント。fetch の実装）が受け付けられる形に正規化する。
// 主な呼び出し元: packages/core/src/config/config.ts（Config 生成時のプロキシ設定）、
// packages/core/src/extension/extensionManager.ts、packages/cli/src/commands/channel/proxy.ts。

/**
 * Normalizes a proxy URL to ensure it has a valid protocol prefix.
 *
 * Many proxy tools and environment variables provide proxy addresses without
 * a protocol prefix (e.g., "127.0.0.1:7860" instead of "http://127.0.0.1:7860").
 * This function adds the "http://" prefix if missing, since HTTP proxies are
 * the most common default.
 *
 * Note: Only HTTP and HTTPS proxies are supported. SOCKS proxies (socks://,
 * socks4://, socks4a://, socks5://, socks5h://) are NOT supported because the
 * underlying undici library does not support them.
 * See: https://github.com/nodejs/undici/issues/2224
 *
 * 日本語
 * プロキシ URL を正規化し、有効なプロトコル接頭辞（scheme）を持つようにする。
 *
 * 多くのプロキシツールや環境変数は、プロトコル接頭辞なしでプロキシアドレスを提供する
 * （例: "http://127.0.0.1:7860" ではなく "127.0.0.1:7860"）。
 * HTTP プロキシが最も一般的な既定値なので、接頭辞が無い場合は "http://" を付与する。
 *
 * 注意: HTTP と HTTPS プロキシのみサポートする。SOCKS プロキシ（socks://, socks4://, socks4a://,
 * socks5://, socks5h://）は、基盤の undici ライブラリが対応していないためサポートしない。
 * 参照: https://github.com/nodejs/undici/issues/2224
 *
 * @param proxyUrl - The proxy URL to normalize（正規化するプロキシ URL）
 * @returns The normalized proxy URL with protocol prefix, or undefined if input is undefined/empty
 *   （プロトコル接頭辞付きに正規化した URL。入力が undefined/空文字なら undefined）
 * @throws Error if a SOCKS proxy URL is provided（SOCKS プロキシ URL が与えられた場合に Error を投げる）
 */
export function normalizeProxyUrl(
  proxyUrl: string | undefined,
): string | undefined {
  if (!proxyUrl) {
    return undefined;
  }

  const trimmed = proxyUrl.trim();
  if (!trimmed) {
    return undefined;
  }

  // Check if the URL already has a protocol prefix
  // Only support http and https protocols (undici limitation)
  // URL が既にプロトコル接頭辞を持つか確認する。
  // http と https のみサポートする（undici の制約）。
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // Reject SOCKS proxies - undici does not support them.
  //
  // Any scheme in the socks family is matched, not just socks/socks4/socks5.
  // The `socks5h` and `socks4a` variants -- which ask the proxy to resolve
  // hostnames, and are what curl, proxychains and most tunnels emit -- were
  // missed by the narrower test, so `HTTPS_PROXY=socks5h://127.0.0.1:1080`
  // fell through to the http:// prefix below and produced
  // `http://socks5h://127.0.0.1:1080`. That parses as the host `socks5h` on
  // port 80, so the user saw an ENOTFOUND for a nonexistent host instead of
  // the actionable message this guard exists to give. A scheme starting with
  // `socks` is always a SOCKS proxy, and prefixing http:// to one is never
  // the right answer.
  //
  // 日本語
  // SOCKS プロキシを拒否する — undici は SOCKS に対応していない。
  //
  // socks/socks4/socks5 だけでなく、socks 系のあらゆるスキームに一致させる。
  // `socks5h` や `socks4a`（ホスト名解決をプロキシ側に任せる種類で、curl・proxychains・
  // 多くのトンネルツールが出力する形式）は以前の狭い判定では漏れていた。そのため
  // `HTTPS_PROXY=socks5h://127.0.0.1:1080` が下の http:// 付与処理まで素通りし、
  // `http://socks5h://127.0.0.1:1080` が生成されていた。これはホスト `socks5h`・ポート 80 と
  // 解釈されるため、ユーザーにはこのガードが本来出すべき対処可能なメッセージではなく、
  // 存在しないホストに対する ENOTFOUND が表示されていた。`socks` で始まるスキームは常に
  // SOCKS プロキシであり、それに http:// を付けるのは決して正解ではない。
  if (/^socks[a-z0-9]*:\/\//i.test(trimmed)) {
    throw new Error(
      `SOCKS proxy is not supported. The underlying HTTP client (undici) only supports HTTP and HTTPS proxies. ` +
        `Please use an HTTP/HTTPS proxy instead, or set up a SOCKS-to-HTTP proxy converter. ` +
        `See: https://github.com/nodejs/undici/issues/2224`,
    );
  }

  // Add http:// prefix for proxy URLs without protocol
  // HTTP is the default for most proxy configurations
  // プロトコルの無いプロキシ URL には http:// を付ける。
  // ほとんどのプロキシ設定では HTTP が既定値である。
  return `http://${trimmed}`;
}
