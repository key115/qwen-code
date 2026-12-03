/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/hooks/index.ts の createHooksCommand() が組み立てる
// `qwen hooks` コマンドの外形（名前・別名・説明・サブコマンド）を検証するユニットテスト。
// 実処理は実行せず、commander の Command 定義だけを確認する。
import { describe, it, expect, vi } from 'vitest';

// 【補足】preAction で使われる出力リスナー初期化を空のモックに差し替え、副作用を避ける。
vi.mock('../../utils/outputListeners.js', () => ({
  initializeOutputListenersAndFlush: vi.fn(),
}));

import { createHooksCommand } from './index.js';

describe('hooksCommand', () => {
  // 【補足】コマンド名 'hooks'・別名 'hook'・説明文に "hook" を含むことを確認。
  it('has the expected command signature', () => {
    const cmd = createHooksCommand();
    expect(cmd.name()).toBe('hooks');
    expect(cmd.aliases()).toContain('hook');
    expect(cmd.description()).toMatch(/hook/i);
  });

  // 【補足】他ツール形式のフック設定を移行する `migrate` サブコマンドが登録されていることを確認。
  // cmd.commands は登録済みサブコマンド（Command）の配列。
  it('registers migrate subcommand', () => {
    const cmd = createHooksCommand();
    const subcommandNames = cmd.commands.map((c) => c.name());
    expect(subcommandNames).toContain('migrate');
  });
});
