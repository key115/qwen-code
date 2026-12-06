/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/index.ts の createSkillsCommand()（`qwen skills`）の
// 定義（名前・別名 skill・説明・6 つのサブコマンド）を検証するユニットテスト。
// サブコマンドの登録漏れや名前の変更（利用者のスクリプトを壊す変更）を検出する。
import { describe, it, expect, vi } from 'vitest';
import { createSkillsCommand } from './index.js';

// 【補足】preAction で使う出力リスナー初期化を空のモックにして副作用を避ける。
// vi.mock は巻き上げられるので、上の import より後に書いても import 前に適用される。
vi.mock('../../utils/outputListeners.js', () => ({
  initializeOutputListenersAndFlush: vi.fn(),
}));

describe('skillsCommand', () => {
  it('should have correct command and aliases', () => {
    const cmd = createSkillsCommand();
    expect(cmd.name()).toBe('skills');
    expect(cmd.aliases()).toContain('skill');
    expect(cmd.description()).toBe('Manage agent skills.');
  });

  it('should register all subcommands', () => {
    const cmd = createSkillsCommand();
    const commandNames = cmd.commands.map((c) => c.name());

    expect(commandNames).toContain('list');
    expect(commandNames).toContain('enable');
    expect(commandNames).toContain('disable');
    expect(commandNames).toContain('install');
    expect(commandNames).toContain('link');
    expect(commandNames).toContain('uninstall');
  });
});
