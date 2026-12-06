/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/uninstall.ts の handleUninstall() / createUninstallCommand()
// （`qwen skills uninstall <名前>`）を検証するユニットテスト。
// 実際の削除は utils/skillUtils.ts の uninstallSkill(名前, スコープ) が行い、見つからなければ null を返す。
// それをモックし、CLI 層の引数の受け渡し・結果表示・未インストール時のエラー表示・失敗時の終了コードを確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】vi.mock ファクトリーから参照するため vi.hoisted でモックを作る。
const mockUninstallSkill = vi.hoisted(() => vi.fn());
const mockExitCli = vi.hoisted(() => vi.fn());

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: mockExitCli,
}));

vi.mock('../../utils/skillUtils.js', () => ({
  uninstallSkill: mockUninstallSkill,
}));

// 【補足】利用者向けメッセージ（coreEvents.emitFeedback）をスパイに置き換え、平文で記録する。
const { emitFeedback, coreEvents } = await vi.hoisted(async () => {
  const { createMockCoreFeedback } = await import(
    '../../test-utils/mockCoreFeedback.js'
  );
  return createMockCoreFeedback({ stripAnsi: true });
});

// 【補足】core は完全モック。このコマンドが使う coreEvents と getErrorMessage だけを提供する。
vi.mock('@qwen-code/core', () => ({
  coreEvents,
  getErrorMessage: vi.fn((e: unknown) =>
    e instanceof Error ? e.message : String(e),
  ),
}));

import { handleUninstall, createUninstallCommand } from './uninstall.js';

describe('skill uninstall command', () => {
  // 【補足】呼び出し履歴をクリアし、process.exit を何もしないモックにする。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  // 【補足】commander のコマンド定義（名前・説明・--scope の短縮形 -s と選択肢）の検証。
  describe('uninstallCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createUninstallCommand();
      expect(cmd.name()).toBe('uninstall');
      expect(cmd.description()).toBe('Uninstalls an agent skill by name.');
    });

    it('should expose -s as a short alias of --scope and accept project', () => {
      const cmd = createUninstallCommand();
      const scopeOption = cmd.options.find((o) => o.long === '--scope');
      expect(scopeOption?.short).toBe('-s');
      expect(scopeOption?.argChoices).toEqual([
        'user',
        'workspace',
        'project',
      ]);
    });
  });

  // 【補足】名前とスコープが uninstallSkill に渡り、成功メッセージと削除した場所が表示されること。
  it('should call uninstallSkill with correct arguments for user scope', async () => {
    mockUninstallSkill.mockResolvedValue({
      location: '/mock/user/skills/test-skill',
    });

    await handleUninstall({
      name: 'test-skill',
      scope: 'user',
    });

    expect(mockUninstallSkill).toHaveBeenCalledWith('test-skill', 'user');
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('Successfully uninstalled skill: test-skill'),
    );
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('location: /mock/user/skills/test-skill'),
    );
  });

  // 【補足】workspace スコープもそのまま渡ること。
  it('should call uninstallSkill with correct arguments for workspace scope', async () => {
    mockUninstallSkill.mockResolvedValue({
      location: '/mock/workspace/skills/test-skill',
    });

    await handleUninstall({
      name: 'test-skill',
      scope: 'workspace',
    });

    expect(mockUninstallSkill).toHaveBeenCalledWith('test-skill', 'workspace');
  });

  // 【補足】uninstallSkill が null（未インストール）を返したら、スコープ名付きのエラーを表示すること。
  // スコープ未指定時は user スコープを対象にする。
  it('should log an error if skill is not found', async () => {
    mockUninstallSkill.mockResolvedValue(null);

    await handleUninstall({ name: 'test-skill' });

    expect(emitFeedback).toHaveBeenCalledWith(
      'error',
      'Skill "test-skill" is not installed in the user scope.',
    );
  });

  // 【補足】削除処理が例外を投げても外に漏らさず、エラー表示と終了コード 1 で終わること。
  it('should handle errors gracefully', async () => {
    mockUninstallSkill.mockRejectedValue(new Error('Uninstall failed'));

    await handleUninstall({ name: 'test-skill' });

    expect(emitFeedback).toHaveBeenCalledWith('error', 'Uninstall failed');
    expect(mockExitCli).toHaveBeenCalledWith(1);
  });
});
