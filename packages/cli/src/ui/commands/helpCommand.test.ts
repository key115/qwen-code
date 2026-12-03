/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /help コマンド（helpCommand.ts）の単体テスト。
// /help はメッセージを履歴に追加するのではなく、戻り値 { type: 'dialog', dialog: 'help' } で
// UI 側にヘルプダイアログを開かせる。その振る舞いとコマンドのメタデータを確認する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { helpCommand } from './helpCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind } from './types.js';

describe('helpCommand', () => {
  let mockContext: CommandContext;
  // 【補足】テスト中に環境変数が書き換えられても afterEach で元に戻せるよう、開始時点のコピーを保存しておく。
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockContext = createMockCommandContext({
      ui: {
        addItem: vi.fn(),
      },
    } as unknown as CommandContext);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.clearAllMocks();
  });

  // ヘルプダイアログを開く結果を返し、履歴（addItem）には何も追加しないこと。
  it('should open the help dialog', async () => {
    if (!helpCommand.action) {
      throw new Error('Help command has no action');
    }

    await expect(helpCommand.action(mockContext, '')).resolves.toEqual({
      type: 'dialog',
      dialog: 'help',
    });
    expect(mockContext.ui.addItem).not.toHaveBeenCalled();
  });

  // /help にはサブコマンドが無いので、引数を渡しても無視して同じダイアログを開くこと。
  it('should ignore arguments because help has no subcommands', async () => {
    if (!helpCommand.action) {
      throw new Error('Help command has no action');
    }

    await expect(helpCommand.action(mockContext, 'commands')).resolves.toEqual({
      type: 'dialog',
      dialog: 'help',
    });
  });

  // 【補足】名前・種別・説明文に加え、canRunDuringStreaming=true（モデル応答のストリーミング中でも実行可能）であることを確認する。
  it('should have the correct command properties', () => {
    expect(helpCommand.name).toBe('help');
    expect(helpCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(helpCommand.argumentHint).toBeUndefined();
    expect(helpCommand.description).toBe('for help on Qwen Code');
    expect(helpCommand.canRunDuringStreaming).toBe(true);
  });
});
