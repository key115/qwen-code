/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エクスポート用 HTML の `<script type="application/json">` 等に
// JSON 文字列を埋め込む際の安全なエスケープを提供する。
// 主な呼び出し元: ./formatters/html.ts の toHtml()、
// ./export-transcript-document.ts（埋め込み後のバイト数計算）。

// 【補足】JSON を HTML の <script> 要素内に直接埋め込むと、文字列中の `</script` で
// 要素が途中で閉じられ、後続がスクリプトとして解釈される（XSS の原因）。そこで:
// 1. `</script` を `<\/script` に置換（大文字小文字を問わない）
// 2. `&` `<` `>` を JSON の \uXXXX エスケープに置換（HTML パーサーに解釈させない）
// 3. U+2028/U+2029（行区切り/段落区切り）を \u エスケープ（古い JS では文字列リテラル内で
//    改行扱いになり構文エラーになるため）
// いずれも JSON.parse() で元の文字列に戻る形なので、データの意味は変わらない。
export function escapeJsonForHtmlScriptData(json: string): string {
  return json
    .replace(/<\/script/gi, '<\\/script')
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
