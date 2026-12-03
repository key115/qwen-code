/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { deleteCommand } from './deleteCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】このファイルの役割: スラッシュコマンド `/delete`（deleteCommand.ts）の単体テスト。
// `/delete` 自身はセッションを削除せず、「削除ダイアログを開いて」という dialog アクションを返すだけ。
// 実際のセッション一覧表示・削除は UI 側（slashCommandProcessor が dialog: 'delete' を受けて開くダイアログ）が担う。
// createMockCommandContext()（test-utils/mockCommandContext.ts）は CommandContext の各サービスを
// モックで埋めたテスト用コンテキストを作るヘルパー。
describe('deleteCommand', () => {
  let mockContext: CommandContext;

  beforeEach(() => {
    mockContext = createMockCommandContext();
  });

  // 【補足】コマンド名と説明文が仕様どおりかを確認する（補完候補やヘルプに表示される値のため）。
  it('should have the correct name and description', () => {
    expect(deleteCommand.name).toBe('delete');
    expect(deleteCommand.description).toBe('Delete a previous session');
  });

  // 【補足】action() の戻り値が { type: 'dialog', dialog: 'delete' } であることを確認する。
  // `action!` の `!` は非 null アサーション（non-null assertion）。action は省略可能プロパティなので、
  // 「必ず存在する」とコンパイラに伝えている（実行時チェックはしない。Java の Objects.requireNonNull とは違う）。
  it('should return a dialog action to open the delete dialog', async () => {
    const result = await deleteCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'delete',
    });
  });
});
