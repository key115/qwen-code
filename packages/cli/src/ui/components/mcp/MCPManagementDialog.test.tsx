/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /mcp コマンドで開く MCP 管理ダイアログ（MCPManagementDialog.tsx）の
// 見た目の最低限の回帰テスト。DialogManager.tsx から表示されるダイアログで、
// 他のダイアログと同じ角丸の外枠（╭ ╮）で描画されることを確認する。
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { MCPManagementDialog } from './MCPManagementDialog.js';
import { renderWithProviders } from '../../../test-utils/render.js';

// 【補足】MCP サーバーの承認状態（ユーザーがサーバー起動を許可したか）を読むモジュールをモックし、
// 常に 'approved' を返す。実ファイル（設定ディレクトリ）を読まずにテストを独立させるため。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../../../config/mcpApprovals.js', () => ({
  loadMcpApprovals: vi.fn(() => ({
    getState: vi.fn(() => 'approved'),
  })),
}));

// 【補足】ダイアログが参照する Config のメソッドだけを持つ最小のスタブ。サーバー 0 件・
// レジストリ未初期化（undefined）の状態を再現する。
// `as unknown as Config` は TypeScript の型チェックを迂回する二段キャストで、
// 本物の Config クラスの全メソッドを実装しなくてもテストに渡せるようにしている。
const createConfig = (): Config =>
  ({
    getMcpServers: () => ({}),
    getToolRegistry: () => undefined,
    getPromptRegistry: () => undefined,
    getResourceRegistry: () => undefined,
    getWorkingDir: () => process.cwd(),
    isMcpServerDisabled: () => false,
  }) as unknown as Config;

describe('MCPManagementDialog', () => {
  // 【補足】renderWithProviders は Ink（ターミナル用 React）のテスト描画ヘルパーで、lastFrame() は
  // 最後に描画された画面の文字列。角丸の罫線文字が含まれていれば border の指定が正しいと判断する。
  it('uses the same rounded outer border as other dialogs', () => {
    const { lastFrame } = renderWithProviders(
      <MCPManagementDialog onClose={vi.fn()} />,
      { config: createConfig() },
    );

    expect(lastFrame()).toContain('╭');
    expect(lastFrame()).toContain('╮');
  });
});
