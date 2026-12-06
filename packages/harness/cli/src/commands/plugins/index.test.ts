/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/plugins/index.ts の createPluginsCommand()（`qwen plugins`）が
// 組み立てるコマンドツリー（名前・別名・説明・サブコマンド・別名）を検証するユニットテスト。
// プラグイン管理の実処理は実行せず、commander の Command 定義だけを確認する。
// Claude Code と同じ操作感（install の別名 i、uninstall の別名 remove/rm など）を保つことも確認している。
import { describe, it, expect, vi } from 'vitest';

// 【補足】preAction で使う出力リスナー初期化を空のモックにして副作用を避ける。
vi.mock('../../utils/outputListeners.js', () => ({
  initializeOutputListenersAndFlush: vi.fn(),
}));

// 【補足】遅延登録ラッパー defer() を恒等関数にし、Command の中身を直接検査できるようにする【推測】。
vi.mock('../../deferred.js', () => ({
  defer: (cmd: Record<string, unknown>) => cmd,
}));

import { createPluginsCommand } from './index.js';

describe('pluginsCommand', () => {
  // 【補足】コマンド名 'plugins'・別名 'plugin'・説明に "plugin" を含むことを確認。
  it('has the expected command signature', () => {
    const cmd = createPluginsCommand();
    expect(cmd.name()).toBe('plugins');
    expect(cmd.aliases()).toContain('plugin');
    expect(cmd.description()).toMatch(/plugin/i);
  });

  // 【補足】ヘルプ文字列の生成だけでプラグインマネージャー（重い初期化）を作らないこと、
  // および製品版専用の組織向けフラグ（--org-id）を list に宣言していないことを確認する。
  // `?.` はオプショナルチェーン（左辺が null/undefined なら undefined を返し例外にしない）。
  it('constructs help without creating a manager or declaring product-only organization flags', () => {
    const command = createPluginsCommand();
    expect(command.helpInformation()).toContain('Manage plugins');
    expect(command.commands.find((child) => child.name() === 'list')?.options.some((option) => option.long === '--org-id')).toBe(false);
  });

  // 【補足】8 つのサブコマンドが登録され、廃止・未公開の 'check' / 'options' が無いことを確認。
  // expect.arrayContaining は「少なくともこれらを含む」（順序不問）という部分一致マッチャー。
  it('registers subcommands', () => {
    const cmd = createPluginsCommand();
    const subcommandNames = cmd.commands.map((c) => c.name());
    expect(subcommandNames).toEqual(
      expect.arrayContaining([
        'list',
        'validate',
        'install',
        'uninstall',
        'enable',
        'disable',
        'update',
        'marketplace',
      ]),
    );
    expect(subcommandNames).not.toContain('check');
    expect(subcommandNames).not.toContain('options');
  });

  // 【補足】Claude Code 互換の別名と、marketplace 配下のサブコマンド（add/list/remove/update と rm 別名）を確認。
  it('registers Claude-compatible plugin aliases', () => {
    const cmd = createPluginsCommand();
    const install = cmd.commands.find((c) => c.name() === 'install');
    const uninstall = cmd.commands.find((c) => c.name() === 'uninstall');
    const marketplace = cmd.commands.find((c) => c.name() === 'marketplace');

    expect(install?.aliases()).toContain('i');
    expect(uninstall?.aliases()).toEqual(
      expect.arrayContaining(['remove', 'rm']),
    );
    expect(marketplace?.commands.map((c) => c.name())).toEqual(
      expect.arrayContaining(['add', 'list', 'remove', 'update']),
    );
    expect(
      marketplace?.commands.find((c) => c.name() === 'remove')?.aliases(),
    ).toContain('rm');
  });
});
