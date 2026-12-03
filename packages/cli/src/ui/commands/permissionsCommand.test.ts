/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { permissionsCommand } from './permissionsCommand.js';
import { type CommandContext, CommandKind } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: `/permissions` スラッシュコマンド（permissionsCommand.ts）の単体テスト。
// このコマンドは許可ルール管理ダイアログを開く「dialog」アクションを返すだけなので、
// テストもコマンドのメタ情報（名前・説明・種別）と戻り値の形だけを確認する。
// 実際のダイアログ表示は packages/cli/src/ui/hooks/slashCommandProcessor.ts が戻り値を見て行うため、
// ここでは UI を描画せずに済む。
describe('permissionsCommand', () => {
  let mockContext: CommandContext;

  // 【補足】createMockCommandContext() は CommandContext（services / ui / session など）を
  // vi.fn() で埋めたダミーを作るテスト用ヘルパー。各テストで新しいものを作り、呼び出し履歴が混ざらないようにする。
  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  // 【補足】ユーザーが入力する `/permissions` の名前と、補完候補に出る説明文が変わっていないことを確認する。
  it('should have the correct name and description', () => {
    expect(permissionsCommand.name).toBe('permissions');
    expect(permissionsCommand.description).toBe('Manage permission rules');
  });

  // 【補足】組み込み（BUILT_IN）コマンドであること。ファイルや MCP 由来のコマンドと区別するための種別。
  it('should be a built-in command', () => {
    expect(permissionsCommand.kind).toBe(CommandKind.BUILT_IN);
  });

  // 【補足】アクションが { type: 'dialog', dialog: 'permissions' } を返すこと。
  // この値を受け取った側が許可ルールダイアログを開くので、形が変わるとダイアログが開かなくなる。
  // `action?.(...)` はオプショナルチェーン呼び出し（action が undefined なら呼ばずに undefined を返す）。
  it('should return an action to open the permissions dialog', () => {
    const actionResult = permissionsCommand.action?.(mockContext, '');
    expect(actionResult).toEqual({
      type: 'dialog',
      dialog: 'permissions',
    });
  });
});
