/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/trust` コマンド（trustCommand.ts）のテスト。
// /trust はフォルダー信頼設定（そのフォルダーのプロジェクト設定やツールを信頼して有効にするか）を
// 管理するダイアログを開く。ここでは名前・種別と、'trust' ダイアログを開くアクションを返すことを確認する。
import { describe, it, expect, beforeEach } from 'vitest';
import { trustCommand } from './trustCommand.js';
import { type CommandContext, CommandKind } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('trustCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  it('should have the correct name and description', () => {
    expect(trustCommand.name).toBe('trust');
    expect(trustCommand.description).toBe('Manage folder trust settings');
  });

  it('should be a built-in command', () => {
    expect(trustCommand.kind).toBe(CommandKind.BUILT_IN);
  });

  it('should return an action to open the trust dialog', () => {
    const actionResult = trustCommand.action?.(mockContext, '');
    expect(actionResult).toEqual({
      type: 'dialog',
      dialog: 'trust',
    });
  });
});
