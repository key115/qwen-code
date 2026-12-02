/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { mcpCommand } from './mcp.js';
import { type Argv } from 'yargs';
import yargs from 'yargs';

// 【補足】このファイルの役割: `qwen mcp` 親コマンド（packages/cli/src/commands/mcp.ts の mcpCommand）の
// yargs 定義を検証するユニットテスト。
// - コマンド名・説明文・builder/handler の型が正しいこと
// - グローバルフラグが混入せず help のみが定義されること
// - add/remove/list/reconnect/approve/reject の 6 サブコマンドが登録されること
// mcpCommand は packages/cli/src/commands/register-top-level-commands.ts からトップレベルに登録される。
describe('mcp command', () => {
  // 【補足】commandMetadata.mcp から展開された command/describe と、builder/handler が関数であることを確認する。
  it('should have correct command definition', () => {
    expect(mcpCommand.command).toBe('mcp');
    expect(mcpCommand.describe).toBe('Manage MCP servers');
    expect(typeof mcpCommand.builder).toBe('function');
    expect(typeof mcpCommand.handler).toBe('function');
  });

  it('should have exactly one option (help flag)', async () => {
    // Test to ensure that the global 'gemini' flags are not added to the mcp command
    // gemini 全体に適用されるフラグが mcp コマンドに加わらないことを確かめる。
    const yargsInstance = yargs();
    const builder = mcpCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('mcp command builder must be a function');
    }
    // 【補足】builder は Argv を返すが、型上は Promise の可能性もあるため await している。
    const builtYargs = await builder(yargsInstance);
    const options = builtYargs.getOptions();

    // Should have exactly 1 option (help flag)
    // オプションはヘルプ用の1つだけ。
    expect(Object.keys(options.key).length).toBe(1);
    expect(options.key).toHaveProperty('help');
  });

  // 【補足】本物の yargs ではなく、メソッドチェーン（mockReturnThis で自分自身を返す）だけを
  // 再現したモックを builder に渡し、command() の呼び出し回数と引数を記録して検証する。
  // `as unknown as Argv` は Java の強制キャストに近く、型チェックを意図的に回避している。
  it('should register add, remove, and list subcommands', () => {
    const mockYargs = {
      command: vi.fn().mockReturnThis(),
      demandCommand: vi.fn().mockReturnThis(),
      version: vi.fn().mockReturnThis(),
    };

    const builder = mcpCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('mcp command builder must be a function');
    }
    builder(mockYargs as unknown as Argv);

    expect(mockYargs.command).toHaveBeenCalledTimes(6);

    // Verify that the specific subcommands are registered
    // 対象のサブコマンドが登録されていることを確認する。
    const commandCalls = mockYargs.command.mock.calls;
    const commandNames = commandCalls.map((call) => call[0].command);

    expect(commandNames).toContain('add <name> <commandOrUrl> [args...]');
    expect(commandNames).toContain('remove <name>');
    expect(commandNames).toContain('list');
    expect(commandNames).toContain('reconnect [server-name]');
    expect(commandNames).toContain('approve [name]');
    expect(commandNames).toContain('reject [name]');

    expect(mockYargs.demandCommand).toHaveBeenCalledWith(
      1,
      'You need at least one command before continuing.',
    );
  });
});
