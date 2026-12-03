/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/settings` スラッシュコマンド（settingsCommand.ts）の単体テスト。
// このコマンドは自分で設定を変更せず、`{ type: 'dialog', dialog: 'settings' }` を返して
// UI（slashCommandProcessor → 設定ダイアログ表示）に「設定画面を開いて」と依頼するだけ。
// そのアクションの形と、コマンド名・説明文・ストリーミング中でも実行可能か
// （canRunDuringStreaming）というメタ情報を検証する。
import { describe, it, expect, beforeEach } from 'vitest';
import { settingsCommand } from './settingsCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

describe('settingsCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  it('should return a dialog action to open the settings dialog', () => {
    if (!settingsCommand.action) {
      throw new Error('The settings command must have an action.');
    }
    const result = settingsCommand.action(mockContext, '');
    expect(result).toEqual({
      type: 'dialog',
      dialog: 'settings',
    });
  });

  // 【補足】canRunDuringStreaming=true は、LLM の応答をストリーミング受信している最中でも
  // このコマンドを受け付ける、という意味。設定画面は会話に影響しないので許可されている。
  it('should have the correct name and description', () => {
    expect(settingsCommand.name).toBe('settings');
    expect(settingsCommand.description).toBe(
      'View and edit Qwen Code settings',
    );
    expect(settingsCommand.canRunDuringStreaming).toBe(true);
  });
});
