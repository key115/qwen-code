/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル説明文などの Markdown 文字列から、末尾の 1 個のリンク
// `[テキスト](URL)` を切り出すユーティリティ。UI でリンク部分を別表示するために使う。

// 【補足】正規表現の意味: (1) 先頭からの本文（最短一致）、空白、(2) [ ] 内のリンクテキスト、
// (3) ( ) 内の URL、末尾の空白で行末。リンクが末尾に無ければマッチしない。
const TRAILING_LINK_REGEX = /^(.*?)\s*\[([^\]]+)\]\(([^)]+)\)\s*$/;

/**
 * Parse a markdown description into plain text and optional trailing link.
 *
 * 日本語
 * Markdown の説明文を、プレーンな本文と（あれば）末尾のリンクに分解する。
 * リンクが無ければ description に元の文字列全体を入れ、linkText/linkURL は空文字にする。
 *
 * @example
 * parseMarkdownDescription("A model. [Learn More](https://example.com)")
 * // { description: "A model.", linkText: "Learn More", linkURL: "https://example.com" }
 */
export function parseMarkdownDescription(md: string): {
  description: string;
  linkText: string;
  linkURL: string;
} {
  const matches = TRAILING_LINK_REGEX.exec(md);
  if (!matches) {
    return { description: md, linkText: '', linkURL: '' };
  }
  return {
    description: matches[1],
    linkText: matches[2],
    linkURL: matches[3],
  };
}
