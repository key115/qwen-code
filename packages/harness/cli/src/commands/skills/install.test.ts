/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/install.ts の handleInstall() / createInstallCommand()
// （`qwen skills install <ソース>`）を検証するユニットテスト。
// スキルのソース（Git リポジトリ URL やローカルパス）を取得して user / workspace スコープへ配置する処理で、
// 実体は utils/skillUtils.ts の installSkill(ソース, スコープ, サブパス, onLog, requestConsent)。
// ここではそれをモックし、CLI 層が次を正しく行うかを確認する:
//   - 引数・オプション（--scope / -s、project 別名、--path サブディレクトリ）の受け渡し
//   - 同意確認（第三者のスキルを導入する前の確認）: 通常は問い合わせ、--consent なら確認文を表示して省略、
//     拒否されたら中断して終了コード 1
//   - 進捗ログ（onLog）と結果・エラーの利用者向け表示（coreEvents.emitFeedback）
import { vi, describe, it, expect, beforeEach } from 'vitest';

// 【補足】vi.mock ファクトリーから参照するモックは vi.hoisted で作る（巻き上げ順の問題を避けるため）。
// requestConsentNonInteractive は非対話（標準入力から y/n を読む）同意確認、
// skillsConsentString は同意を求める説明文を作る関数。
const mockInstallSkill = vi.hoisted(() => vi.fn());
const mockRequestConsentNonInteractive = vi.hoisted(() => vi.fn());
const mockSkillsConsentString = vi.hoisted(() => vi.fn());
const mockExitCli = vi.hoisted(() => vi.fn());

vi.mock('../../utils/exitCli.js', () => ({
  exitCli: mockExitCli,
}));

vi.mock('../../utils/skillUtils.js', () => ({
  installSkill: mockInstallSkill,
}));

vi.mock('../../utils/skillConsent.js', () => ({
  requestConsentNonInteractive: mockRequestConsentNonInteractive,
  skillsConsentString: mockSkillsConsentString,
}));

// 【補足】利用者向けメッセージ（coreEvents.emitFeedback）をスパイに置き換え、ANSI を除いた平文で記録する。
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

import { handleInstall, createInstallCommand } from './install.js';

describe('skill install command', () => {
  // 【補足】process.exit を無効化し、同意確認は既定で「同意する」を返すように設定する。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    mockSkillsConsentString.mockResolvedValue('Mock Consent String');
    mockRequestConsentNonInteractive.mockResolvedValue(true);
  });

  // 【補足】commander のコマンド定義（名前・説明・--scope の短縮形と選択肢）の検証。
  describe('installCommand', () => {
    it('should have correct command and describe', () => {
      const cmd = createInstallCommand();
      expect(cmd.name()).toBe('install');
      expect(cmd.description()).toContain('Installs an agent skill');
    });

    it('should expose -s as a short alias of --scope', () => {
      const cmd = createInstallCommand();
      const scopeOption = cmd.options.find((o) => o.long === '--scope');
      expect(scopeOption?.short).toBe('-s');
    });

    it('should accept project as a scope value alongside user and workspace', () => {
      const cmd = createInstallCommand();
      const scopeOption = cmd.options.find((o) => o.long === '--scope');
      expect(scopeOption?.argChoices).toEqual([
        'user',
        'workspace',
        'project',
      ]);
    });
  });

  // 【補足】installSkill のモックは、本物と同様に第 5 引数の同意確認コールバック（rc）を呼んでから結果を返す。
  // これにより「同意確認が非対話の問い合わせ関数に確認文を渡して呼ばれる」ことまで検証できる。
  // 成功時はスキル名と配置先（location）が表示されること。
  it('should call installSkill with correct arguments for user scope', async () => {
    mockInstallSkill.mockImplementation(async (_s, _sc, _p, _ol, rc) => {
      await rc([]);
      return [{ name: 'test-skill', location: '/mock/user/skills/test-skill' }];
    });

    await handleInstall({
      source: 'https://example.com/repo.git',
      scope: 'user',
    });

    expect(mockInstallSkill).toHaveBeenCalledWith(
      'https://example.com/repo.git',
      'user',
      undefined,
      expect.any(Function),
      expect.any(Function),
    );
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('Successfully installed skill: test-skill'),
    );
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      expect.stringContaining('location: /mock/user/skills/test-skill'),
    );
    expect(mockRequestConsentNonInteractive).toHaveBeenCalledWith(
      'Mock Consent String',
    );
  });

  // 【補足】--consent 指定時は問い合わせを省略するが、何に同意したかは記録として表示すること。
  // CI などの非対話環境で使うためのフラグ。
  it('should skip prompt and log consent when --consent is provided', async () => {
    mockInstallSkill.mockImplementation(async (_s, _sc, _p, _ol, rc) => {
      await rc([]);
      return [{ name: 'test-skill', location: '/mock/user/skills/test-skill' }];
    });

    await handleInstall({
      source: 'https://example.com/repo.git',
      consent: true,
    });

    expect(mockRequestConsentNonInteractive).not.toHaveBeenCalled();
    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      'You have consented to the following:',
    );
    expect(emitFeedback).toHaveBeenCalledWith('info', 'Mock Consent String');
    expect(mockInstallSkill).toHaveBeenCalled();
  });

  // 【補足】installSkill が onLog（第 4 引数）で通知した進捗が、そのまま利用者に表示されること。
  it('should surface installation progress to the user', async () => {
    mockInstallSkill.mockImplementation(async (source, _sc, _p, onLog) => {
      onLog(`Cloning skill from ${source}...`);
      return [{ name: 'test-skill', location: '/mock/user/skills/test-skill' }];
    });

    await handleInstall({ source: 'https://example.com/repo.git' });

    expect(emitFeedback).toHaveBeenCalledWith(
      'info',
      'Cloning skill from https://example.com/repo.git...',
    );
  });

  // 【補足】同意が拒否されたら installSkill 側が例外で中断し、エラー表示と終了コード 1 になること。
  it('should abort installation if consent is denied', async () => {
    mockRequestConsentNonInteractive.mockResolvedValue(false);
    mockInstallSkill.mockImplementation(async (_s, _sc, _p, _ol, rc) => {
      if (!(await rc([]))) {
        throw new Error('Skill installation cancelled by user.');
      }
      return [];
    });

    await handleInstall({
      source: 'https://example.com/repo.git',
    });

    expect(emitFeedback).toHaveBeenCalledWith(
      'error',
      'Skill installation cancelled by user.',
    );
    expect(mockExitCli).toHaveBeenCalledWith(1);
  });

  // 【補足】workspace スコープと、リポジトリ内のサブディレクトリ（path）が第 2・第 3 引数で渡ること。
  it('should call installSkill with correct arguments for workspace scope and subpath', async () => {
    mockInstallSkill.mockResolvedValue([
      { name: 'test-skill', location: '/mock/workspace/skills/test-skill' },
    ]);

    await handleInstall({
      source: 'https://example.com/repo.git',
      scope: 'workspace',
      path: 'my-skills-dir',
    });

    expect(mockInstallSkill).toHaveBeenCalledWith(
      'https://example.com/repo.git',
      'workspace',
      'my-skills-dir',
      expect.any(Function),
      expect.any(Function),
    );
  });

  // 【補足】インストール失敗時は例外を外に漏らさず、エラーメッセージを表示して終了コード 1 で終わること。
  it('should handle errors gracefully', async () => {
    mockInstallSkill.mockRejectedValue(new Error('Install failed'));

    await handleInstall({ source: '/local/path' });

    expect(emitFeedback).toHaveBeenCalledWith('error', 'Install failed');
    expect(mockExitCli).toHaveBeenCalledWith(1);
  });
});
