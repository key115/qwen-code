/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';

// 【補足】このファイルの役割: packages/cli/src/commands/sessions.ts の sessionsCommand
// （`qwen sessions` 親コマンド）の yargs 定義を検証する。
// - コマンド名・説明・builder/handler の形が正しいこと
// - グローバルフラグ（--model など）を引き継がず help だけを持つこと
// - list / ps / controllers の 3 サブコマンドが登録され、サブコマンドが必須であること
// サブコマンドの中身はそれぞれ sessions/list.test.ts などでテストする。

// Subcommand modules are stubbed so this file tests wiring only — loading
// the real ones would pull the whole core barrel in behind them.
// このファイルはサブコマンドの登録だけを検証する。
// 実際のモジュールを読み込むと core の一括エクスポート全体が読み込まれるので、テスト用の実装に差し替える。
vi.mock('./sessions/list.js', () => ({
  listCommand: {
    command: 'list',
    describe: 'List sessions',
  },
}));

vi.mock('./sessions/ps.js', () => ({
  psCommand: {
    command: 'ps',
    describe: 'List interactive Qwen Code sessions running right now',
  },
}));

vi.mock('./sessions/controllers.js', () => ({
  controllersCommand: {
    command: 'controllers',
    describe: 'Manage trusted controller tokens',
  },
}));

import { sessionsCommand } from './sessions.js';
import { type Argv } from 'yargs';
import yargs from 'yargs';

describe('sessions command', () => {
  it('should have correct command definition', () => {
    expect(sessionsCommand.command).toBe('sessions');
    expect(sessionsCommand.describe).toBe('Manage Qwen Code sessions');
    expect(typeof sessionsCommand.builder).toBe('function');
    expect(typeof sessionsCommand.handler).toBe('function');
  });

  // 【補足】新しい yargs インスタンスで builder を実行し、登録されたオプションが help のみであることを確認する。
  // 親 CLI のグローバルオプションが混ざると `qwen sessions --help` に無関係なフラグが並んでしまうため。
  it('should not inherit global flags', async () => {
    const yargsInstance = yargs();
    const builder = sessionsCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('sessions command builder must be a function');
    }
    const builtYargs = await builder(yargsInstance);
    // getOptions() exists at runtime but is not in @types/yargs.
    // mcp.test.ts uses the same pattern and is excluded from typecheck.
    // getOptions() は実行時には存在するが @types/yargs に定義されていない。
    // mcp.test.ts も同じ方法を使い、型検査の対象外になっている。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const options = (builtYargs as any).getOptions();

    // Should have exactly 1 option (help flag)
    // オプションはヘルプ用の1つだけ。
    expect(Object.keys(options.key).length).toBe(1);
    expect(options.key).toHaveProperty('help');
  });

  // 【補足】command / demandCommand / version だけを持つ最小の偽 yargs（mockReturnThis でメソッドチェーン可能）
  // を builder に渡し、サブコマンドの登録数・名前と、サブコマンド未指定時のエラーメッセージを確認する。
  it('should register the list, ps and controllers subcommands', () => {
    const mockYargs = {
      command: vi.fn().mockReturnThis(),
      demandCommand: vi.fn().mockReturnThis(),
      version: vi.fn().mockReturnThis(),
    };

    const builder = sessionsCommand.builder;
    if (typeof builder !== 'function') {
      throw new Error('sessions command builder must be a function');
    }
    builder(mockYargs as unknown as Argv);

    expect(mockYargs.command).toHaveBeenCalledTimes(3);

    const commandCalls = mockYargs.command.mock.calls;
    const commandNames = commandCalls.map((call) => call[0].command);

    expect(commandNames).toContain('list');
    expect(commandNames).toContain('ps');
    expect(commandNames).toContain('controllers');

    expect(mockYargs.demandCommand).toHaveBeenCalledWith(
      1,
      'You need at least one command before continuing.',
    );
  });
});
