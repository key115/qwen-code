/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { authCommand } from './authCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/auth`（別名 /connect, /login）スラッシュコマンド（authCommand.ts）のテスト。
// 対話モードでは認証設定ダイアログを開く `dialog` アクションを返し、非対話モード（-p 実行など）や
// ACP（IDE 連携などで使う Agent Client Protocol）モードではダイアログを出せないので、
// 環境変数での設定方法を案内する `message` を返す、という分岐を検証する。
describe('authCommand', () => {
  // 【補足】各テストの前に、createMockCommandContext()（test-utils/mockCommandContext.ts）で
  // 全メソッドが vi.fn() のコマンドコンテキストを作り直し、テスト間で状態が漏れないようにする。
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  // 【補足】既定（対話モード）では auth ダイアログを開くアクションを返すこと。
  // `if (!authCommand.action) throw` は action が省略可能プロパティ（`action?:`）なので、
  // TypeScript の型を「定義済み」に絞り込む（型ガード）ためのもの。
  it('should return a dialog action to open the auth dialog', () => {
    if (!authCommand.action) {
      throw new Error('The auth command must have an action.');
    }

    const result = authCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'auth',
    });
  });

  // 【補足】executionMode が未設定（undefined）のときも対話モード扱いになり、ダイアログを開くこと。
  it('should return a dialog action when execution mode is undefined', () => {
    if (!authCommand.action) {
      throw new Error('The auth command must have an action.');
    }

    mockContext.executionMode = undefined;
    const result = authCommand.action(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'auth',
    });
  });

  // 【補足】it.each で非対話モードと ACP モードの 2 パターンをまとめて検証する（%s に各値が入る）。
  // `as const` は配列をリテラル型の読み取り専用タプルにする指定で、executionMode の型を
  // 'non_interactive' | 'acp' に絞るために付けている。
  it.each(['non_interactive', 'acp'] as const)(
    'should return an info message in %s mode',
    (executionMode) => {
      if (!authCommand.action) {
        throw new Error('The auth command must have an action.');
      }

      mockContext.executionMode = executionMode;
      const result = authCommand.action(mockContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content:
          'Authentication configuration is only available in interactive mode. To configure authentication, run Qwen Code interactively and use /auth, or set environment variables: OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL.',
      });
    },
  );

  // 【補足】3 つの実行モードすべてで利用可能なコマンドとして登録されていること。
  it('should support interactive, non-interactive, and ACP modes', () => {
    expect(authCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  // 【補足】コマンド名・別名・説明文が期待どおりであること。
  it('should have the correct name and description', () => {
    expect(authCommand.name).toBe('auth');
    expect(authCommand.altNames).toEqual(['connect', 'login']);
    expect(authCommand.description).toBe('Connect an LLM provider');
  });
});
