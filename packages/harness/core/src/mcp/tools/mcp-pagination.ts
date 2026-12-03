/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーの一覧取得 API（tools/list, prompts/list, resources/list など）の
// ページング（cursor による続き取得）が無限ループしないよう見張るガード。
// 利用元: mcp-tool.ts / mcp-prompt.ts / mcp-resource.ts の一覧取得ループ。

/** A server inventing cursors forever is cut off rather than looping. （カーソルを永遠に作り続けるサーバーは、ループさせずに打ち切る） */
const MAX_PAGES = 100;

/**
 * Guards a catalog cursor loop: a cursor seen before means the server is not
 * advancing, and an endless supply of new ones is bounded by a page count.
 * Throws a normal Error; the discovery caller decides how to report it.
 *
 * 日本語
 * カタログ取得のカーソルループを保護する。一度見たカーソルが再び来たらサーバーが先に進んでいないと判断し、
 * 新しいカーソルが際限なく来る場合はページ数の上限で打ち切る。
 * 通常の Error を投げるだけで、どう報告するかは検出（discovery）側の呼び出し元が決める。
 */
export class McpCursorPager {
  private readonly seen = new Set<string>();
  private pages = 0;

  // 【補足】次ページを取りに行く前に毎回呼ぶ。cursor が undefined なら最終ページなので何もしない。
  // catalog はエラーメッセージ用の一覧種別名（例: "tools/list"）。
  next(cursor: string | undefined, catalog: string): void {
    if (cursor === undefined) return;
    if (this.seen.has(cursor)) {
      throw new Error(
        `MCP ${catalog} pagination returned the same cursor twice; stopping`,
      );
    }
    this.seen.add(cursor);
    this.pages += 1;
    if (this.pages > MAX_PAGES) {
      throw new Error(
        `MCP ${catalog} pagination exceeded ${MAX_PAGES} pages; stopping`,
      );
    }
  }
}
