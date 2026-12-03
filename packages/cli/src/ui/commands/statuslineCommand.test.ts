/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/statusline` スラッシュコマンド（statuslineCommand.ts）の単体テスト。
// 画面下部のステータスライン表示をカスタマイズするコマンドで、引数の有無で動作が分かれる:
//   1. 引数なし／空白のみ → プリセット選択ダイアログを開く（type: 'dialog'）
//   2. 引数あり → その文を含むプロンプトを LLM に送信し（type: 'submit_prompt'）、
//      エージェントにステータスライン設定を作ってもらう
// この分岐が正しく行われるかを検証する。
import { describe, it, expect, beforeEach } from 'vitest';
import { statuslineCommand } from './statuslineCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('statuslineCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  it('should have the correct name and description', () => {
    expect(statuslineCommand.name).toBe('statusline');
    expect(statuslineCommand.description).toBeDefined();
  });

  it('should open the preset dialog when no args are provided', () => {
    if (!statuslineCommand.action) {
      throw new Error('statusline command must have an action');
    }

    const result = statuslineCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'statusline',
    });
  });

  // 【補足】ユーザーの要望文がそのまま LLM 向けプロンプトに埋め込まれることを確認する。
  // プロンプト全体は長い指示文なので stringContaining で要望文が含まれることだけ見ている。
  it('should use user-provided args as the prompt', () => {
    if (!statuslineCommand.action) {
      throw new Error('statusline command must have an action');
    }

    const result = statuslineCommand.action(
      mockContext,
      'show model name and git branch',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [
        {
          text: expect.stringContaining('show model name and git branch'),
        },
      ],
    });
  });

  // 【補足】空白だけの引数は trim して「引数なし」と同じ扱いになることを確認する。
  // これがないと空白だけの空っぽなプロンプトが LLM に送られてしまう。
  it('should open the preset dialog when args are whitespace only', () => {
    if (!statuslineCommand.action) {
      throw new Error('statusline command must have an action');
    }

    const result = statuslineCommand.action(mockContext, '   ');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'statusline',
    });
  });
});
