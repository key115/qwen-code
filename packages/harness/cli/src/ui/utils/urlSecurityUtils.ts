/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import url from 'node:url';

// 【補足】このファイルの役割: ホモグラフ攻撃（homograph attack）対策のユーティリティ。
// 例えばキリル文字の「а」を使った「аpple.com」はラテン文字の apple.com と見分けにくいが、
// 実体は別ドメイン（Punycode では xn--pple-43d.com のようになる）。
// エージェントが Web 取得などのツールで URL にアクセスする前の承認ダイアログで、
// Unicode 表記と Punycode 表記を並べて見せ、ユーザーが偽ドメインに気付けるようにする。
// 主な利用先: ui/components/messages/ToolConfirmationMessage.tsx（getDeceptiveUrlDetails）、
// ui/components/messages/confirmation-bodies.tsx（toUnicodeUrl）、
// ui/components/messages/confirmationOptions.ts・acp/acpSupport.ts（safeHostname）。

/**
 * Details about a deceptive URL.
 */
// 見た目が紛らわしい URL の詳細。
export interface DeceptiveUrlDetails {
  /** The Unicode version of the visually deceptive URL. */
  // 見た目が紛らわしい URL の Unicode 表記。
  originalUrl: string;
  /** The ASCII-safe Punycode version of the URL. */
  // ASCII で安全に表せる URL の Punycode 表記。
  punycodeUrl: string;
}

/**
 * Whether a hostname contains non-ASCII or Punycode markers.
 *
 * @param hostname The hostname to check.
 * @returns true if deceptive markers are found, false otherwise.
 */
// hostname に非 ASCII 文字または Punycode の目印があるか調べ、見つかれば true を返す。
// 【補足】'xn--' は Punycode で符号化された国際化ドメイン（IDN）ラベルの接頭辞。
// 正規表現 /[^\x00-\x7F]/ は ASCII 以外の文字を 1 つでも含むかの判定。
function containsDeceptiveMarkers(hostname: string): boolean {
  return (
    // eslint-disable-next-line no-control-regex
    hostname.toLowerCase().includes('xn--') || /[^\x00-\x7F]/.test(hostname)
  );
}

/**
 * Converts a URL (string or object) to its visually deceptive Unicode version.
 *
 * This function manually reconstructs the URL to bypass the automatic Punycode
 * conversion performed by the WHATWG URL class when setting the hostname.
 *
 * @param urlInput The URL string or URL object to convert.
 * @returns The reconstructed URL string with the hostname in Unicode.
 */
// URL の文字列またはオブジェクトを、紛らわしさを確認できる Unicode 表記に変換する。
// WHATWG の URL クラスはホスト名の設定時に自動で Punycode にするため、手作業で組み立て、Unicode のホスト名を持つ URL 文字列を返す。
export function toUnicodeUrl(urlInput: string | URL): string {
  try {
    const urlObj = typeof urlInput === 'string' ? new URL(urlInput) : urlInput;
    const punycodeHost = urlObj.hostname;
    const unicodeHost = url.domainToUnicode(punycodeHost);

    // Reconstruct the URL manually because the WHATWG URL class automatically
    // Punycodes the hostname if we try to set it.
    // WHATWG の URL クラスではホスト名を設定すると自動的に Punycode になるため、ここでは URL を手作業で組み立てる。
    const protocol = urlObj.protocol + '//';
    const credentials = urlObj.username
      ? `${urlObj.username}${urlObj.password ? ':' + urlObj.password : ''}@`
      : '';
    const port = urlObj.port ? ':' + urlObj.port : '';

    return `${protocol}${credentials}${unicodeHost}${port}${urlObj.pathname}${urlObj.search}${urlObj.hash}`;
  } catch {
    return typeof urlInput === 'string' ? urlInput : urlInput.href;
  }
}

/**
 * Extracts deceptive URL details if a URL hostname contains non-ASCII characters
 * or is already in Punycode.
 *
 * @param urlString The URL string to check.
 * @returns DeceptiveUrlDetails if a potential deceptive URL is detected, otherwise null.
 */
// urlString のホスト名に非 ASCII 文字がある場合、またはすでに Punycode の場合、紛らわしい URL の可能性を示す DeceptiveUrlDetails を返す。
// 該当しなければ null。
export function getDeceptiveUrlDetails(
  urlString: string,
): DeceptiveUrlDetails | null {
  try {
    // 【補足】スキームのない文字列（例: example.com）は URL として扱わない。
    // new URL() は相対 URL を解釈できず例外になるため、その前に早期リターンしている。
    if (!urlString.includes('://')) {
      return null;
    }

    const urlObj = new URL(urlString);

    if (!containsDeceptiveMarkers(urlObj.hostname)) {
      return null;
    }

    return {
      originalUrl: toUnicodeUrl(urlObj),
      punycodeUrl: urlObj.href,
    };
  } catch {
    // If URL parsing fails, it's not a valid URL we can safely analyze.
    // 解析に失敗した場合は、安全に調べられる有効な URL ではない。
    return null;
  }
}

/**
 * Extracts the hostname from a URL string.
 * Returns the raw string if URL parsing fails.
 */
// URL 文字列からホスト名を取り出す。
// 解析に失敗したら元の文字列を返す。
export function safeHostname(urlString: string): string {
  try {
    return new URL(urlString).hostname;
  } catch {
    return urlString;
  }
}
