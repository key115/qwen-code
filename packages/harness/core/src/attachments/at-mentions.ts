/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー入力から `@path` / `@"path with spaces"` 形式の
// メンション（at-mention）を抽出する小さなパーサー。
// 主な呼び出し元:
//   - attachments/generators/file-generators.ts の parseMentionedFiles()（@ファイル参照の添付）
//   - attachments/generators/mcp-resource-generators.ts（@server:resource 形式の MCP リソース参照）
// 抽出結果の解釈（ファイルかエージェント名か等）は呼び出し側が行い、ここは字句の切り出しのみを担う。

// 【補足】抽出された 1 件のメンション。value は `@` を除いた本体、
// quoted は `@"..."` のようにダブルクォートで囲まれていたかどうか
// （囲まれていれば空白を含むパスも許され、呼び出し側は末尾句読点の除去などを行わない）。
export interface AtMention {
  value: string;
  quoted: boolean;
}

// 【補足】正規表現の意味:
//   (^|[\s。！？、]) … 行頭、空白、または日本語の句読点の直後にある @ だけを対象にする
//                      （`user@example.com` の語中の @ や `\@` のようにエスケープされた @ はマッチしない）
//   "([^"]+)"       … クォート付き形式。match[2] に入る
//   ([^\s"]+)       … クォートなし形式。空白までを match[3] に入る
// `g` フラグ付きの正規表現を String.prototype.matchAll() に渡すと、全マッチを順に列挙できる
// （Java の Matcher.find() ループに相当）。
/** Only explicit, boundary-delimited mentions; emails and escaped @ stay text. （明示的で、境界で区切られたメンションのみを対象とする。メールアドレスやエスケープされた @ はテキストのまま残す。） */
export function parseAtMentions(input: string): AtMention[] {
  const mentions: AtMention[] = [];
  const pattern = /(^|[\s。！？、])@(?:"([^"]+)"|([^\s"]+))/g;
  for (const match of input.matchAll(pattern)) {
    mentions.push({
      value: match[2] ?? match[3],
      quoted: match[2] !== undefined,
    });
  }
  return mentions;
}
