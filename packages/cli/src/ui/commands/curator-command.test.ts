/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/curator`（curator-command.ts）の単体テスト。
// `/curator` はエージェントが自動生成したスキル（auto-skill）のライフサイクル（active → stale → archived）を
// 手動で確認・操作するコマンド。status（引数なし）/ run [--dry-run] / pin / unpin / restore を検証する。
// 実処理はコア（packages/core/src/skills/skill-curator.ts）の関数なので、それらをモックに差し替え、
// 「正しい引数で呼ぶか」「スキル一覧のキャッシュ再読み込み（refreshCache）をいつ行うか」「エラー表示」
// 「安全モード・未信頼フォルダーでの変更系操作のブロック」を確認する。
// vi.hoisted() でモック関数群を先に作るのは、ファイル先頭へ巻き上げ（hoist）られる vi.mock() から参照するため。
const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  run: vi.fn(),
  restore: vi.fn(),
  setPinned: vi.fn(),
  refreshCache: vi.fn(),
  isSafeMode: vi.fn(),
  isTrustedFolder: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  getAutoSkillCuratorStatus: mocks.getStatus,
  runAutoSkillCurator: mocks.run,
  restoreArchivedAutoSkill: mocks.restore,
  setAutoSkillPinned: mocks.setPinned,
}));

// 【補足】モック設定の後で対象モジュールを import している（vi.mock は巻き上げられるので順序上の必須ではないが、意図を明示する書き方）。
import { curatorCommand } from './curator-command.js';

describe('curator command', () => {
  let context: CommandContext;

  // 【補足】既定状態: 安全モードでない・信頼済みフォルダー・stale（使われなくなった）スキルが 1 件ある状態を返す。
  // context は必要な config メソッドだけを持つ最小限のオブジェクトを CommandContext として扱う。
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.isSafeMode.mockReturnValue(false);
    mocks.isTrustedFolder.mockReturnValue(true);
    context = {
      services: {
        config: {
          getProjectRoot: () => '/project',
          getSkillManager: () => ({ refreshCache: mocks.refreshCache }),
          isSafeMode: mocks.isSafeMode,
          isTrustedFolder: mocks.isTrustedFolder,
        },
      },
    } as unknown as CommandContext;
    mocks.getStatus.mockResolvedValue({
      lastRunAt: undefined,
      active: [],
      stale: [
        {
          directoryName: 'auto-skill-old',
          skillName: 'old',
          state: 'stale',
          lastActivityAt: '2026-01-01T00:00:00.000Z',
          useCount: 0,
          pinned: false,
        },
      ],
      archived: [],
    });
  });

  // 【補足】引数なしの `/curator` で状態（スキル一覧）を info メッセージとして表示することを確認する。
  it('shows status from the bare parent command', async () => {
    const result = await curatorCommand.action!(context, '');

    expect(mocks.getStatus).toHaveBeenCalledWith('/project');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
    expect((result as { content: string }).content).toContain('auto-skill-old');
  });

  // 【補足】`run --dry-run` はプレビューのみ（ファイルを変更しない）。アーカイブ候補・名前衝突でスキップされたものを表示し、
  // 何も変わらないのでスキルキャッシュの再読み込みはしないことを確認する。
  it('runs a non-mutating preview', async () => {
    mocks.run.mockResolvedValue({
      dryRun: true,
      checked: 1,
      seeded: [],
      markedStale: [],
      reactivated: [],
      archived: ['auto-skill-old'],
      skippedCollisions: ['auto-skill-collision'],
      skippedErrors: [],
    });
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    const result = await runCommand.action!(context, '--dry-run');

    expect(mocks.run).toHaveBeenCalledWith('/project', { dryRun: true });
    expect(mocks.refreshCache).not.toHaveBeenCalled();
    expect((result as { content: string }).content).toContain(
      'Archive candidates:\n  auto-skill-old',
    );
    expect((result as { content: string }).content).toContain(
      'Skipped archive collisions:\n  auto-skill-collision',
    );
  });

  // 【補足】実際に（dry-run でなく）アーカイブした場合は、スキル一覧が変わるので refreshCache を 1 回呼ぶことを確認する
  // （呼ばないとアーカイブ済みスキルが引き続き使える候補として残ってしまう）。
  it('refreshes skill discovery after a live archive', async () => {
    mocks.run.mockResolvedValue({
      dryRun: false,
      checked: 1,
      seeded: [],
      markedStale: [],
      reactivated: [],
      archived: ['auto-skill-old'],
      skippedCollisions: [],
      skippedErrors: [],
    });
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    await runCommand.action!(context, '');

    expect(mocks.refreshCache).toHaveBeenCalledTimes(1);
  });

  // 【補足】実行してもアーカイブが 0 件なら、不要な再読み込みはしないことを確認する。
  it('does not refresh skill discovery when a live run archives nothing', async () => {
    mocks.run.mockResolvedValue({
      dryRun: false,
      checked: 1,
      seeded: [],
      markedStale: [],
      reactivated: [],
      archived: [],
      skippedCollisions: [],
      skippedErrors: [],
    });
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    const result = await runCommand.action!(context, '');

    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect(mocks.refreshCache).not.toHaveBeenCalled();
  });

  // 【補足】アーカイブ自体は成功し、その後のキャッシュ再読み込みだけが失敗しても、結果は成功（info）として報告することを確認する。
  it('keeps a successful live run successful when cache refresh fails', async () => {
    mocks.run.mockResolvedValue({
      dryRun: false,
      checked: 1,
      seeded: [],
      markedStale: [],
      reactivated: [],
      archived: ['auto-skill-old'],
      skippedCollisions: [],
      skippedErrors: [],
    });
    mocks.refreshCache.mockRejectedValue(new Error('refresh exploded'));
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    const result = await runCommand.action!(context, '');

    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect((result as { content: string }).content).toContain(
      'Archived skills:\n  auto-skill-old',
    );
  });

  // 【補足】restore でアーカイブ済みスキルを復元し、スキル一覧の再読み込みを行うことを確認する。
  it('restores an archived directory and refreshes skill discovery', async () => {
    const restoreCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'restore',
    )!;

    const result = await restoreCommand.action!(context, 'auto-skill-old');

    expect(mocks.restore).toHaveBeenCalledWith('/project', 'auto-skill-old');
    expect(mocks.refreshCache).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
  });

  // 【補足】復元は成功し再読み込みだけ失敗した場合も、成功として報告することを確認する。
  it('keeps a successful restore successful when cache refresh fails', async () => {
    mocks.refreshCache.mockRejectedValue(new Error('refresh exploded'));
    const restoreCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'restore',
    )!;

    const result = await restoreCommand.action!(context, 'auto-skill-old');

    expect(mocks.restore).toHaveBeenCalledWith('/project', 'auto-skill-old');
    expect(result).toMatchObject({ type: 'message', messageType: 'info' });
    expect((result as { content: string }).content).toContain(
      'Restored auto-skill: auto-skill-old',
    );
  });

  // 【補足】pin（自動整理の対象外にする）と unpin（戻す）が setAutoSkillPinned を true / false で呼ぶことを確認する。
  // toHaveBeenNthCalledWith(n, ...) は「n 回目の呼び出しの引数」を検証する。
  it('pins and unpins a managed auto-skill', async () => {
    const pinCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'pin',
    )!;
    const unpinCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'unpin',
    )!;

    await pinCommand.action!(context, 'auto-skill-old');
    await unpinCommand.action!(context, 'auto-skill-old');

    expect(mocks.setPinned).toHaveBeenNthCalledWith(
      1,
      '/project',
      'auto-skill-old',
      true,
    );
    expect(mocks.setPinned).toHaveBeenNthCalledWith(
      2,
      '/project',
      'auto-skill-old',
      false,
    );
  });

  // 【補足】状態の読み込みに失敗したら、原因を含むエラーメッセージを返すことを確認する。
  it('reports an error when reading status fails', async () => {
    mocks.getStatus.mockRejectedValue(new Error('state unreadable'));

    const result = await curatorCommand.action!(context, '');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'state unreadable',
    );
  });

  // 【補足】run が失敗したらエラーを返し、キャッシュ再読み込みはしないことを確認する。
  it('reports an error and skips refresh when a live run fails', async () => {
    mocks.run.mockRejectedValue(new Error('run exploded'));
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    const result = await runCommand.action!(context, '');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain('run exploded');
    expect(mocks.refreshCache).not.toHaveBeenCalled();
  });

  // 【補足】restore が失敗したらエラーを返し、キャッシュ再読み込みはしないことを確認する。
  it('reports an error and skips refresh when restore fails', async () => {
    mocks.restore.mockRejectedValue(new Error('restore exploded'));
    const restoreCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'restore',
    )!;

    const result = await restoreCommand.action!(context, 'auto-skill-old');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain(
      'restore exploded',
    );
    expect(mocks.refreshCache).not.toHaveBeenCalled();
  });

  // 【補足】pin が失敗したらエラーを返すことを確認する。
  it('reports an error when pinning fails', async () => {
    mocks.setPinned.mockRejectedValue(new Error('pin exploded'));
    const pinCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'pin',
    )!;

    const result = await pinCommand.action!(context, 'auto-skill-old');

    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
    expect((result as { content: string }).content).toContain('pin exploded');
  });

  // 【補足】run は `--dry-run` 以外の引数（ここでは `--days 1`）を受け付けず、コア処理を呼ばずにエラーにすることを確認する。
  it('rejects unsupported run arguments', async () => {
    const runCommand = curatorCommand.subCommands!.find(
      (command) => command.name === 'run',
    )!;

    const result = await runCommand.action!(context, '--days 1');

    expect(mocks.run).not.toHaveBeenCalled();
    expect(result).toMatchObject({ type: 'message', messageType: 'error' });
  });

  // 【補足】安全モード、または未信頼のワークスペースでは、変更系操作（run・pin・unpin・restore）をすべてエラーで拒否し、
  // 読み取り専用の操作（状態表示・run --dry-run）だけは許可することを確認する。
  // 変更系は信頼できないリポジトリでファイルを書き換えないための防御（mutationGuard）。
  // Promise.all で 4 つの変更系操作を並行実行し、結果がすべて error であることをまとめて確認している。
  it.each([
    ['safe mode', true, true],
    ['an untrusted workspace', false, false],
  ])(
    'blocks mutations but preserves read-only commands in %s',
    async (_name, safeMode, trustedFolder) => {
      mocks.isSafeMode.mockReturnValue(safeMode);
      mocks.isTrustedFolder.mockReturnValue(trustedFolder);
      mocks.run.mockResolvedValue({
        dryRun: true,
        checked: 0,
        seeded: [],
        markedStale: [],
        reactivated: [],
        archived: [],
        skippedCollisions: [],
        skippedErrors: [],
      });
      const runCommand = curatorCommand.subCommands!.find(
        (command) => command.name === 'run',
      )!;
      const pinCommand = curatorCommand.subCommands!.find(
        (command) => command.name === 'pin',
      )!;
      const unpinCommand = curatorCommand.subCommands!.find(
        (command) => command.name === 'unpin',
      )!;
      const restoreCommand = curatorCommand.subCommands!.find(
        (command) => command.name === 'restore',
      )!;

      const statusResult = await curatorCommand.action!(context, '');
      const previewResult = await runCommand.action!(context, '--dry-run');
      const blockedResults = await Promise.all([
        runCommand.action!(context, ''),
        pinCommand.action!(context, 'auto-skill-old'),
        unpinCommand.action!(context, 'auto-skill-old'),
        restoreCommand.action!(context, 'auto-skill-old'),
      ]);

      expect(statusResult).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
      expect(previewResult).toMatchObject({
        type: 'message',
        messageType: 'info',
      });
      expect(mocks.run).toHaveBeenCalledTimes(1);
      expect(mocks.run).toHaveBeenCalledWith('/project', { dryRun: true });
      expect(mocks.setPinned).not.toHaveBeenCalled();
      expect(mocks.restore).not.toHaveBeenCalled();
      expect(mocks.refreshCache).not.toHaveBeenCalled();
      for (const result of blockedResults) {
        expect(result).toMatchObject({
          type: 'message',
          messageType: 'error',
        });
      }
    },
  );
});
