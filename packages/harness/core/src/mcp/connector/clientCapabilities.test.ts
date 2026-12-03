/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: connectMcpServer.ts の buildClientCapabilities() のテスト。
// buildClientCapabilities() は MCP の initialize 時にクライアント（Qwen Code）側が
// サーバーへ広告する ClientCapabilities（roots / elicitation / extensions）を組み立てる。
// ここでは「コネクタ由来の拡張 ID」と「ホスト（埋め込み先アプリ）が渡す拡張ペイロード」の
// マージ規則と、何も渡さないときの最小構成を確認する。
import { describe, expect, it } from 'vitest';
import { buildClientCapabilities } from './connectMcpServer.js';

describe('buildClientCapabilities', () => {
  // 【補足】コネクタ側は拡張 ID の一覧だけを持ち（値は空オブジェクト {} になる）、ホスト側は
  // 拡張ごとの具体的な設定値（ペイロード）を持つ。同じ ID が両方にあればホスト側の値が優先される
  // ことを確認する。また、ホストの extensions のうちプレーンオブジェクトでない値（ignored: 42）は
  // 捨てられること、elicitation=true で elicitation: {} が広告されることもあわせて検証する。
  it('merges host extension payloads over connector extension ids', () => {
    const capabilities = buildClientCapabilities(
      true,
      ['qoder/auth-state', 'io.modelcontextprotocol/ui'],
      {
        extensions: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
          ignored: 42,
        },
      },
    );

    expect(capabilities.extensions).toEqual({
      'qoder/auth-state': {},
      'io.modelcontextprotocol/ui': {
        mimeTypes: ['text/html;profile=mcp-app'],
      },
    });
    expect(capabilities.elicitation).toEqual({});
    expect(capabilities.roots).toEqual({ listChanged: true });
  });

  // 【補足】elicitation 非対応・拡張なし・ホスト指定なしの場合は、roots だけの最小構成になり、
  // 空の extensions キーが付かないことを確認する（不要なキーで一部サーバーが壊れるのを防ぐ）。
  it('leaves capabilities untouched when no host extensions are given', () => {
    expect(buildClientCapabilities(false, [], undefined)).toEqual({
      roots: { listChanged: true },
    });
  });
});
