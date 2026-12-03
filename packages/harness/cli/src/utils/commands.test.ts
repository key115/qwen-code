/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { parseSlashCommand } from './commands.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: commands.ts の parseSlashCommand() のテスト。ユーザーが入力した
// 「/memory add some data」のようなスラッシュコマンド文字列を、登録済みコマンドの木構造
// （親コマンド → subCommands）と照合し、次の 3 つを返す関数:
//   - commandToExecute: 実行すべきコマンド（見つからなければ undefined）
//   - args: コマンド部分を除いた残りの引数文字列
//   - canonicalPath: 別名（altNames）を正式名に直したコマンドのパス（例: ['memory', 'add']）
// isAlias は別名で呼ばれたかどうか。入力の解釈を誤ると、意図しないコマンドが実行されたり、
// 引数がコマンド名として食われたりする。

// Mock command structure for testing
// テスト用の模擬コマンド構造。
// 【補足】help（組み込み）、commit（スキル）、memory（別名 mem。サブコマンド add / clear(別名 c) を持つ）の 3 つ。
const mockCommands: readonly SlashCommand[] = [
  {
    name: 'help',
    description: 'Show help',
    action: async () => {},
    kind: CommandKind.BUILT_IN,
  },
  {
    name: 'commit',
    description: 'Commit changes',
    action: async () => {},
    kind: CommandKind.SKILL,
  },
  {
    name: 'memory',
    description: 'Manage memory',
    altNames: ['mem'],
    subCommands: [
      {
        name: 'add',
        description: 'Add to memory',
        action: async () => {},
        kind: CommandKind.BUILT_IN,
      },
      {
        name: 'clear',
        description: 'Clear memory',
        altNames: ['c'],
        action: async () => {},
        kind: CommandKind.BUILT_IN,
      },
    ],
    kind: CommandKind.BUILT_IN,
  },
];

describe('parseSlashCommand', () => {
  it('preserves the question-mark command prefix', () => {
    // 【補足】'/' だけでなく '?' で始まる入力（例: ?help）もコマンドとして解釈されることを確認。
    const result = parseSlashCommand('?help', mockCommands);
    expect(result.commandToExecute?.name).toBe('help');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['help']);
  });

  it('should parse a simple command without arguments', () => {
    const result = parseSlashCommand('/help', mockCommands);
    expect(result.commandToExecute?.name).toBe('help');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['help']);
    expect(result.isAlias).toBe(false);
  });

  it('should parse a simple command with arguments', () => {
    const result = parseSlashCommand(
      '/commit -m "Initial commit"',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('commit');
    expect(result.args).toBe('-m "Initial commit"');
    expect(result.canonicalPath).toEqual(['commit']);
  });

  it('should parse a subcommand', () => {
    const result = parseSlashCommand('/memory add', mockCommands);
    expect(result.commandToExecute?.name).toBe('add');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['memory', 'add']);
    expect(result.isAlias).toBe(false);
  });

  it('should parse a subcommand with arguments', () => {
    const result = parseSlashCommand(
      '/memory add some important data',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('add');
    expect(result.args).toBe('some important data');
    expect(result.canonicalPath).toEqual(['memory', 'add']);
  });

  it('should handle a command alias', () => {
    const result = parseSlashCommand('/mem add some data', mockCommands);
    expect(result.commandToExecute?.name).toBe('add');
    expect(result.args).toBe('some data');
    expect(result.canonicalPath).toEqual(['memory', 'add']);
    expect(result.isAlias).toBe(true);
  });

  it('should handle a subcommand alias', () => {
    const result = parseSlashCommand('/memory c', mockCommands);
    expect(result.commandToExecute?.name).toBe('clear');
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual(['memory', 'clear']);
    expect(result.isAlias).toBe(true);
  });

  it('should return undefined for an unknown command', () => {
    // 【補足】未知のコマンドでは実行対象なし。args には '/' を除いた入力全体が残る。
    const result = parseSlashCommand('/unknown', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
    expect(result.args).toBe('unknown');
    expect(result.canonicalPath).toEqual([]);
    expect(result.isAlias).toBe(false);
  });

  it('should return the parent command if subcommand is unknown', () => {
    // 【補足】サブコマンドとして一致しない語は、親コマンド（memory）への引数として扱う。
    const result = parseSlashCommand(
      '/memory unknownsub some args',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('memory');
    expect(result.args).toBe('unknownsub some args');
    expect(result.canonicalPath).toEqual(['memory']);
  });

  it('should handle extra whitespace', () => {
    const result = parseSlashCommand(
      '  /memory   add  some data  ',
      mockCommands,
    );
    expect(result.commandToExecute?.name).toBe('add');
    expect(result.args).toBe('some data');
    expect(result.canonicalPath).toEqual(['memory', 'add']);
  });

  it('should return undefined if query does not start with a slash', () => {
    const result = parseSlashCommand('help', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
  });

  it('should handle an empty query', () => {
    const result = parseSlashCommand('', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
  });

  it('should handle a query with only a slash', () => {
    const result = parseSlashCommand('/', mockCommands);
    expect(result.commandToExecute).toBeUndefined();
    expect(result.args).toBe('');
    expect(result.canonicalPath).toEqual([]);
  });

  describe('backtracking', () => {
    // 【補足】「バックトラック」= いったんサブコマンドと一致しても、そのサブコマンドが引数を取らない
    // （takesArgs: false）のに引数が付いていたら、親コマンドに戻って「サブコマンド名 + 引数」全体を
    // 親への引数として扱う仕組み。例: /plan copy foo で、copy が引数を取らないなら
    // /plan に 'copy foo' を渡す。ただし親に action（実行処理）が無ければ戻れないのでサブコマンドのまま。
    const backtrackingCommands: readonly SlashCommand[] = [
      {
        name: 'parent',
        description: 'Parent command',
        kind: CommandKind.BUILT_IN,
        action: async () => {},
        subCommands: [
          {
            name: 'notakes',
            description: 'Subcommand that does not take arguments',
            kind: CommandKind.BUILT_IN,
            takesArgs: false,
            action: async () => {},
          },
          {
            name: 'takes',
            description: 'Subcommand that takes arguments',
            kind: CommandKind.BUILT_IN,
            takesArgs: true,
            action: async () => {},
          },
        ],
      },
    ];

    it('should backtrack to parent if subcommand has takesArgs: false and args are provided', () => {
      const result = parseSlashCommand(
        '/parent notakes some prompt',
        backtrackingCommands,
      );
      expect(result.commandToExecute?.name).toBe('parent');
      expect(result.args).toBe('notakes some prompt');
      expect(result.canonicalPath).toEqual(['parent']);
      expect(result.isAlias).toBe(false);
    });

    it('should NOT backtrack if subcommand has takesArgs: false but NO args are provided', () => {
      const result = parseSlashCommand('/parent notakes', backtrackingCommands);
      expect(result.commandToExecute?.name).toBe('notakes');
      expect(result.args).toBe('');
      expect(result.canonicalPath).toEqual(['parent', 'notakes']);
    });

    it('should NOT backtrack if subcommand has takesArgs: true and args are provided', () => {
      const result = parseSlashCommand(
        '/parent takes some args',
        backtrackingCommands,
      );
      expect(result.commandToExecute?.name).toBe('takes');
      expect(result.args).toBe('some args');
      expect(result.canonicalPath).toEqual(['parent', 'takes']);
    });

    it('should NOT backtrack if parent has NO action', () => {
      const noActionCommands: readonly SlashCommand[] = [
        {
          name: 'parent',
          description: 'Parent without action',
          kind: CommandKind.BUILT_IN,
          subCommands: [
            {
              name: 'notakes',
              description: 'Subcommand without args',
              kind: CommandKind.BUILT_IN,
              takesArgs: false,
              action: async () => {},
            },
          ],
        },
      ];
      const result = parseSlashCommand(
        '/parent notakes some args',
        noActionCommands,
      );
      // It stays with the subcommand because parent can't handle it
      // 親コマンドは処理できないので、サブコマンドで扱う。
      expect(result.commandToExecute?.name).toBe('notakes');
      expect(result.args).toBe('some args');
      expect(result.canonicalPath).toEqual(['parent', 'notakes']);
    });

    it('should NOT backtrack if subcommand is NOT marked with takesArgs: false', () => {
      const result = parseSlashCommand(
        '/parent takes some args',
        backtrackingCommands,
      );
      expect(result.commandToExecute?.name).toBe('takes');
      expect(result.args).toBe('some args');
      expect(result.canonicalPath).toEqual(['parent', 'takes']);
    });

    it('should backtrack if subcommand has takesArgs: false and args are provided (like /plan copy foo)', () => {
      const result = parseSlashCommand(
        '/parent notakes some prompt',
        backtrackingCommands,
      );
      expect(result.commandToExecute?.name).toBe('parent');
      expect(result.args).toBe('notakes some prompt');
      expect(result.canonicalPath).toEqual(['parent']);
    });
  });

  describe('MCP prompt marker', () => {
    // 【補足】MCP サーバーが提供するプロンプトは、補完候補に「server:prompt (MCP)」のような表示名で出る。
    // ユーザーがその表示名をそのまま入力しても、空白を含む「(MCP)」をコマンド名の一部として結合し、
    // 内部名 mcp__server__prompt のコマンドに一致させることを確認する。
    const mcpCommands: readonly SlashCommand[] = [
      ...mockCommands,
      {
        name: 'mcp__server__prompt',
        displayName: 'server:prompt (MCP)',
        description: 'An MCP prompt',
        action: async () => {},
        kind: CommandKind.MCP_PROMPT,
      },
    ];

    it('should merge the (MCP) marker into the command token without args', () => {
      const result = parseSlashCommand('/server:prompt (MCP)', mcpCommands);
      expect(result.commandToExecute?.name).toBe('mcp__server__prompt');
      expect(result.args).toBe('');
      expect(result.canonicalPath).toEqual(['mcp__server__prompt']);
    });

    it('should merge the (MCP) marker into the command token and keep remaining args', () => {
      const result = parseSlashCommand(
        '/server:prompt (MCP) arg1 arg2',
        mcpCommands,
      );
      expect(result.commandToExecute?.name).toBe('mcp__server__prompt');
      expect(result.args).toBe('arg1 arg2');
      expect(result.canonicalPath).toEqual(['mcp__server__prompt']);
    });

    it('should leave normal commands unaffected', () => {
      const result = parseSlashCommand('/commit arg', mcpCommands);
      expect(result.commandToExecute?.name).toBe('commit');
      expect(result.args).toBe('arg');
      expect(result.canonicalPath).toEqual(['commit']);
    });

    // Intentional edge case (matches upstream behavior): the merge happens
    // purely lexically, so "(MCP)" after a non-MCP command still gets merged
    // into the command token, which then matches nothing.
    // 上流実装に合わせた境界例。字句だけを見て結合するので、
    // MCP 以外のコマンドの後に "(MCP)" があってもコマンドトークンに
    // 結合され、どのコマンドとも一致しなくなる。
    it('should merge "(MCP)" even when the preceding token is not an MCP prompt', () => {
      const result = parseSlashCommand('/help (MCP) hi', mcpCommands);
      expect(result.commandToExecute).toBeUndefined();
      expect(result.args).toBe('help (MCP) hi');
      expect(result.canonicalPath).toEqual([]);
    });
  });
});
