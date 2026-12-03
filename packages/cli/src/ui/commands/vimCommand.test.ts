/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: `/vim` コマンド（vimCommand.ts）のテスト。
// /vim は入力欄の Vim キーバインドモードを切り替える。切り替え処理そのものは ui.toggleVimEnabled
// （モック）に任せ、その戻り値（切り替え後に有効なら true）に応じた案内メッセージを返すことを検証する。

import { describe, it, expect, vi } from 'vitest';
import { vimCommand } from './vimCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('vimCommand', () => {
  it('should have the correct metadata', () => {
    expect(vimCommand.name).toBe('vim');
    expect(vimCommand.description).toBe('toggle vim mode on/off');
    expect(vimCommand.canRunDuringStreaming).toBe(true);
  });

  it('should report entering vim mode when toggled on', async () => {
    const mockContext = createMockCommandContext({
      ui: {
        toggleVimEnabled: vi.fn().mockResolvedValue(true),
      },
    });

    const result = await vimCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Entered Vim mode. Run /vim again to exit.',
    });
  });

  it('should report exiting vim mode when toggled off', async () => {
    const mockContext = createMockCommandContext({
      ui: {
        toggleVimEnabled: vi.fn().mockResolvedValue(false),
      },
    });

    const result = await vimCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Exited Vim mode.',
    });
  });
});
