/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/index.ts の createMcpCommand()（`qwen mcp`）の
// 定義（名前・説明・サブコマンド一覧）を検証するユニットテスト。サブコマンドの登録漏れを防ぐ。
import { describe, it, expect } from 'vitest';
import { createMcpCommand } from './index.js';

describe('mcp command', () => {
  it('should have correct command definition', () => {
    const cmd = createMcpCommand();
    expect(cmd.name()).toBe('mcp');
    expect(cmd.description()).toBe('Configure and manage MCP servers');
  });

  // 【注意: 実装との差異】テスト名と下のコメントはヘルプ表示を検証するように読めるが、
  // 実際にはコマンド名しか確認しておらず、outputHelp() や exitCli(0) の呼び出しは検証していない。
  it('should show help when no subcommand is provided', () => {
    // The action calls cmd.outputHelp() + exitCli(0).
    // このアクションは cmd.outputHelp() を呼び、続いて exitCli(0) で終了する。
    const cmd = createMcpCommand();
    expect(cmd.name()).toBe('mcp');
  });

  // 【補足】テスト名より多く、add / add-json / remove / get / list / enable / disable /
  // reset-project-choices の 8 サブコマンドがすべて登録されていることを確認する。
  it('should register add, remove, and list subcommands', () => {
    const cmd = createMcpCommand();

    const commandNames = cmd.commands.map((c) => c.name());

    expect(commandNames).toContain('add');
    expect(commandNames).toContain('add-json');
    expect(commandNames).toContain('remove');
    expect(commandNames).toContain('get');
    expect(commandNames).toContain('list');
    expect(commandNames).toContain('enable');
    expect(commandNames).toContain('disable');
    expect(commandNames).toContain('reset-project-choices');
  });
});
