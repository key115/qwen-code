/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フッター（Footer.tsx）に表示される MCP ヘルスピル（MCPHealthPill.tsx）の
// ラベル文字列を作る純粋関数 getPillLabel() の単体テスト。
// - 入力は hooks/useMCPHealth.ts が集計する MCPHealthSnapshot（サーバー総数・切断数・接続中数・接続済み数）。
// - 空文字 '' を返すとピル自体が非表示になる、という約束を検証する。
// - React を描画せず関数だけを呼ぶので、UI テストより軽量で境界条件を網羅しやすい。
import { describe, it, expect } from 'vitest';
import { getPillLabel } from './MCPHealthPill.js';
import type { MCPHealthSnapshot } from '../../hooks/useMCPHealth.js';

// 【補足】テスト用のスナップショット生成ヘルパー。全カウント 0 を既定値とし、
// 必要なフィールドだけ overrides で上書きする（Partial<T> は全プロパティを省略可能にした型。
// Java のビルダーで一部だけ set するイメージ）。
function snapshot(
  overrides: Partial<MCPHealthSnapshot> = {},
): MCPHealthSnapshot {
  return {
    totalCount: 0,
    disconnectedCount: 0,
    connectingCount: 0,
    connectedCount: 0,
    ...overrides,
  };
}

describe('MCPHealthPill / getPillLabel', () => {
  // 【補足】MCP サーバーが 1 つも設定されていないユーザーにピルを出さないことを確認する。
  it('returns empty when no servers are configured', () => {
    expect(getPillLabel(snapshot())).toBe('');
  });

  it('returns empty when all servers are connected', () => {
    expect(getPillLabel(snapshot({ totalCount: 2, connectedCount: 2 }))).toBe(
      '',
    );
  });

  // 【補足】起動直後の「接続中」は一時的な状態なので警告扱いしない（v1 の仕様）。
  // ここで表示すると起動のたびにピルがちらつくため、オフラインだけを数える。
  it('returns empty when servers are only connecting (transient — not surfaced in v1)', () => {
    expect(getPillLabel(snapshot({ totalCount: 1, connectingCount: 1 }))).toBe(
      '',
    );
  });

  // 【補足】単数形/複数形（'MCP' / 'MCPs'）の切り替えを検証する 2 ケース。
  it('uses singular form for one offline server', () => {
    expect(
      getPillLabel(snapshot({ totalCount: 1, disconnectedCount: 1 })),
    ).toBe('1 MCP offline');
  });

  it('uses plural form for multiple offline servers', () => {
    expect(
      getPillLabel(snapshot({ totalCount: 3, disconnectedCount: 3 })),
    ).toBe('3 MCPs offline');
  });

  // 【補足】状態が混在していても、ラベルの数字は disconnectedCount だけから作られることを確認する。
  it('counts only disconnected when mixed with connecting/connected', () => {
    expect(
      getPillLabel(
        snapshot({
          totalCount: 4,
          disconnectedCount: 1,
          connectingCount: 1,
          connectedCount: 2,
        }),
      ),
    ).toBe('1 MCP offline');
  });
});
