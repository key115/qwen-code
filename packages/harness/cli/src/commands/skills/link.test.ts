/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/link.ts の handleLink() / createLinkCommand()
// （`qwen skills link <パス>`）を検証するユニットテスト。
// link はローカルのスキルディレクトリをコピーせずシンボリックリンクで登録するコマンドで、
// 開発中のスキルを編集しながら即座に試すのに使う。実体は utils/skillUtils.ts の
// linkSkill(パス, スコープ, onLog, requestConsent) で、ここではそれをモックして CLI 層の
// 引数の受け渡し・結果表示・エラー時の終了コードを確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleLink, createLinkCommand } from './link.js';

// 【補足】vi.mock ファクトリーから参照するため vi.hoisted でモックを作る。
const mockLinkSkill = vi.hoisted(() => vi.fn());
const mockRequestConsentNonInteractive = vi.hoisted(() => vi.fn());
const mockSkillsConsentString = vi.hoisted(() => vi.fn());
const mockExitCli = vi.hoisted(() => vi.fn());

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: mockExitCli,
}));

vi.mock('../../utils/skillUtils.js', () => ({
  linkSkill: mockLinkSkill,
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

vi.mock('../../utils/skillConsent.js', () => ({
  requestConsentNonInteractive: mockRequestConsentNonInteractive,
  skillsConsentString: mockSkillsConsentString,
}));

describe('skills link command', () => {
  // 【補足】呼び出し履歴をクリアし、process.exit を何もしないモックにする。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  // 【補足】commander のコマンド定義（名前・説明・--scope の短縮形 -s と選択肢）の検証。
  describe('linkCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createLinkCommand();
      expect(cmd.name()).toBe('link');
      expect(cmd.description()).toContain('Links an agent skill');
    });

    it('should expose -s as a short alias of --scope and accept project', () => {
      const cmd = createLinkCommand();
      const scopeOption = cmd.options.find((o) => o.long === '--scope');
      expect(scopeOption?.short).toBe('-s');
      expect(scopeOption?.argChoices).toEqual([
        'user',
        'workspace',
        'project',
      ]);
    });
  });

  // 【補足】パスとスコープがそのまま linkSkill に渡り、成功メッセージが表示されること。
  it('should call linkSkill with correct arguments', async () => {
    const sourcePath = '/source/path';
    mockLinkSkill.mockResolvedValue([
      { name: 'test-skill', location: '/dest/path' },
    ]);

    await handleLink({ path: sourcePath, scope: 'user' });

    expect(mockLinkSkill).toHaveBeenCalledWith(
      sourcePath,
      'user',
      expect.any(Function),
      expect.any(Function),
    );
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('Successfully linked skills'),
    );
  });

  // 【補足】失敗時はエラーメッセージを表示し、終了コード 1 で終わること。
  it('should handle linkSkill failure', async () => {
    mockLinkSkill.mockRejectedValue(new Error('Link failed'));

    await handleLink({ path: '/some/path' });

    expect(emitFeedback).toHaveBeenCalledWith('error', 'Link failed');
    expect(mockExitCli).toHaveBeenCalledWith(1);
  });
});
