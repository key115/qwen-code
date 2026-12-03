/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「モデルが以前読んだファイルが、その後ディスク上で変更された」
// ことを検出してコンテキストに差分スニペットを注入する際の、サイズ上限と切り詰め処理を定義する。
// 呼び出し元は attachments/generators/file-generators.ts の変更検出処理
// （各ファイルの snippet を truncateChangedFileSnippet() で切り詰め、合計予算から差し引く）。
// 上限が無いと、大きなファイルの変更で 1 ターンのコンテキストウィンドウが一気に圧迫される。

// 【補足】CHANGED_FILE_SNIPPET_MAX_BYTES は 1 ファイルあたり 8 KiB、
// CHANGED_FILES_TOTAL_MAX_BYTES は 1 回の検出で注入する全ファイル合計 16 KiB。
// いずれも文字数ではなく UTF-8 のバイト数で数える。
/** Limits apply to newly injected snippets per detection pass, not per session. （上限は 1 回の検出処理で新たに注入するスニペットに対して適用され、セッション全体の累計ではない。） */
export const CHANGED_FILE_SNIPPET_MAX_BYTES = 8 * 1024;
export const CHANGED_FILES_TOTAL_MAX_BYTES = 16 * 1024;

// 【補足】処理手順:
//   1. 内容が maxBytes 以内ならそのまま返す（truncated: false）。
//   2. 超える場合、末尾に付ける案内文（marker）のバイト数を予算から先に差し引く。
//      予算が案内文すら入らないほど小さければ空文字を返す。
//   3. 切断位置がマルチバイト文字の途中（UTF-8 の継続バイト 0b10xxxxxx = `& 0xc0 === 0x80`）
//      にならないよう、文字の先頭まで位置を戻す。
//   4. さらに最後の改行で切り、行の途中で途切れないようにしてから案内文を付ける。
// 戻り値の型は推論（明示的な型注釈なし）で `{ content: string; truncated: boolean }` になる。
/** Keep valid UTF-8 and count the truncation marker inside the budget. （有効な UTF-8 を保ち、切り詰め案内文のサイズも予算内に含めて数える。） */
export function truncateChangedFileSnippet(content: string, maxBytes: number) {
  const bytes = Buffer.from(content);
  if (bytes.length <= maxBytes) return { content, truncated: false };
  const marker =
    '\n... [Changes truncated. Use Read with offset and limit to inspect more.]';
  let end = Math.max(0, maxBytes - Buffer.byteLength(marker));
  if (end === 0) return { content: '', truncated: true };
  while ((bytes[end] & 0xc0) === 0x80) end--;
  const prefix = bytes.subarray(0, end).toString('utf8');
  const newline = prefix.lastIndexOf('\n');
  return {
    content: (newline > 0 ? prefix.slice(0, newline) : prefix) + marker,
    truncated: true,
  };
}
