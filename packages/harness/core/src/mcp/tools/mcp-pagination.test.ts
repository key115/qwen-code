/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { McpCursorPager } from './mcp-pagination.js';

// 【補足】このファイルの役割: mcp-pagination.ts の McpCursorPager（MCP の一覧取得 API の
// cursor ページングが無限ループしないよう見張るガード）の単体テスト。
// 壊れた／悪意ある MCP サーバーが同じ cursor を返し続けたり、新しい cursor を無限に作り続けたりしても、
// ツール検出（discovery）処理が永久に止まらないことを保証する。

describe('McpCursorPager', () => {
  // 【補足】同じ cursor が 2 回来たら「サーバーが先に進んでいない」と判断して例外を投げることを確認。
  // これがないと同じページを取得し続ける無限ループになる。
  it('rejects a cursor it has already seen', () => {
    const pager = new McpCursorPager();
    pager.next('page-2', 'tools/list');

    expect(() => pager.next('page-2', 'tools/list')).toThrow(/same cursor/);
  });

  // 【補足】毎回違う cursor を返すサーバーでも、上限（MAX_PAGES = 100 ページ）を超えたら打ち切ることを確認。
  // 100 回目までは成功し、101 回目（page-100）で /exceeded/ を含むエラーになる境界値テスト。
  it('bounds a server that keeps inventing new cursors', () => {
    const pager = new McpCursorPager();
    for (let page = 0; page < 100; page += 1) {
      pager.next(`page-${page}`, 'tools/list');
    }

    expect(() => pager.next('page-100', 'tools/list')).toThrow(/exceeded/);
  });
});
