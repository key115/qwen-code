/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/theme` コマンド（themeCommand.ts）のテスト。
// /theme は色テーマ選択ダイアログを開くアクション（type: 'dialog'）を返す。
// ただし環境変数 NO_COLOR（色出力を無効にする慣習的な設定）が設定されていればダイアログを開かず案内メッセージを返す。
// process.env を書き換えるため、元の値を保存して afterEach で戻している（他テストへの影響防止）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import process from 'node:process';
import { themeCommand } from './themeCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('themeCommand', () => {
  let mockContext: CommandContext;
  const previousNoColor = process.env['NO_COLOR'];

  beforeEach(() => {
    mockContext = createMockCommandContext();
    delete process.env['NO_COLOR'];
  });

  afterEach(() => {
    if (previousNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = previousNoColor;
  });

  it('should return a dialog action to open the theme dialog', () => {
    // Ensure the command has an action to test.
    //
    // 日本語
    // テスト対象のアクションがコマンドにあることを確認する。
    if (!themeCommand.action) {
      throw new Error('The theme command must have an action.');
    }

    const result = themeCommand.action(mockContext, '');

    // Assert that the action returns the correct object to trigger the theme dialog.
    //
    // 日本語
    // テーマダイアログを開くための正しいオブジェクトをアクションが返すことを検証する。
    expect(result).toEqual({
      type: 'dialog',
      dialog: 'theme',
    });
  });

  // 【補足】NO_COLOR が設定されていると色テーマは意味を持たないため、ダイアログの代わりに情報メッセージを返す。
  it('returns a message instead of opening the dialog when NO_COLOR is set', () => {
    if (!themeCommand.action) {
      throw new Error('The theme command must have an action.');
    }
    process.env['NO_COLOR'] = '1';

    const result = themeCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Theme configuration unavailable due to NO_COLOR env variable.',
    });
  });

  it('should have the correct name and description', () => {
    expect(themeCommand.name).toBe('theme');
    expect(themeCommand.description).toBe('change the theme');
    expect(themeCommand.canRunDuringStreaming).toBe(true);
  });
});
