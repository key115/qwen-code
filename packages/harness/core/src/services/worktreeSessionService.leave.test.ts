/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeSessionService の leave（セッション途中で worktree から元の
// ディレクトリへ戻る）と finalize（セッション終了時の worktree の扱いを決める）の単体テスト。
// action は次の 3 種類:
//   - keep: worktree は残し、所有権だけ解放して元の cwd に戻る
//   - remove: 未保存の変更と所有権を確認したうえで worktree を削除する（cleanupWorktreeSession）
//   - inspect（finalize のみ）: 変更数を調べるだけで副作用なし
// 削除は「まず transcript に退出の意思（pendingExit: true）を記録 → 削除 → null を記録」の順に行い、
// 失敗時には状態を巻き戻すか、少なくとも再開時に復旧できる記録を残すことを重点的に検証する。
// モック構成と beforeEach の準備は worktreeSessionService.enter.test.ts と同じ（共通ファクトリを利用）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  cleanupWorktreeSession,
  countWorktreeChanges,
  readWorktreeBaseCommit,
  findProjectRootForWorktree,
} from './worktreeService.js';
import {
  worktreeSessionService,
} from './worktreeSessionService.js';
import {
  claimWorktreeOwnership,
  inspectWorktreeOwnership,
  isWorktreeOwnedBySession,
  readWorktreeOwnerState,
  releaseWorktreeOwnershipForHandoff,
  releaseWorktreeOwnership,
} from './worktree-owner-state.js';
import { createRuntimeConfig } from '../test-utils/worktreeSession.js';
import { FileHistoryManager } from '../file-history/file-history.js';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { resetForTest, setCwdChangedCallback } from '../utils/Shell.js';
import type { WorktreeSettings } from './worktree/contracts.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn(actual.stat),
  };
});

vi.mock('./worktreeService.js', async (importOriginal) => {
  const { createWorktreeServiceMock } = await import(
    '../test-utils/worktreeSession.js'
  );
  return createWorktreeServiceMock(
    await importOriginal<typeof import('./worktreeService.js')>(),
  );
});

vi.mock('./worktree-owner-state.js', async () => {
  const { createWorktreeOwnerMock } = await import(
    '../test-utils/worktreeSession.js'
  );
  return createWorktreeOwnerMock();
});

vi.mock('../utils/gitUtils.js', () => ({
  resolveGitRepositoryLayout: vi.fn(),
}));

// 【補足】「session-1 が所有者（lifecycle: 'owner'）として worktree に入っている」状態の設定を作るヘルパー。
function makeActiveWorktreeSettings(
  worktreeCwd: string,
  originalCwd: string,
): WorktreeSettings {
  return {
    name: 'feature',
    path: path.dirname(path.dirname(worktreeCwd)),
    worktreeCwd,
    baseSha: 'base-sha',
    lifecycle: 'owner',
    originalCwd,
    worktreeBranch: 'worktree-feature',
    originalBranch: 'main',
    sessionId: 'session-1',
  };
}

describe('WorktreeSessionService.leave', () => {
  let temporaryRoot: string;
  let originalCwd: string;
  let worktreePath: string;
  let processCwd: string;

  // 【補足】enter のテストと同じ準備に加え、readWorktreeBaseCommit が 'durable-base' を返すようにする。
  // remove 時の変更数チェックが、設定上の baseSha ではなく worktree に永続化された基準コミットを
  // 使うことを確認するため。
  beforeEach(async () => {
    vi.clearAllMocks();
    processCwd = process.cwd();
    temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-session-'));
    originalCwd = path.join(temporaryRoot, 'repo', 'apps', 'desktop');
    worktreePath = path.join(temporaryRoot, 'worktree', 'apps', 'desktop');
    await fs.mkdir(originalCwd, { recursive: true });
    await fs.mkdir(worktreePath, { recursive: true });
    originalCwd = await fs.realpath(originalCwd);
    worktreePath = await fs.realpath(worktreePath);
    resetForTest(originalCwd);
    process.chdir(originalCwd);
    vi.mocked(claimWorktreeOwnership).mockResolvedValue('owned');
    vi.mocked(inspectWorktreeOwnership).mockResolvedValue('owned-by-session');
    vi.mocked(isWorktreeOwnedBySession).mockResolvedValue(true);
    vi.mocked(readWorktreeOwnerState).mockResolvedValue(null);
    vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue('released');
    vi.mocked(releaseWorktreeOwnership).mockResolvedValue(true);
    vi.mocked(cleanupWorktreeSession).mockResolvedValue({ removed: true });
    vi.mocked(countWorktreeChanges).mockResolvedValue({
      changedFiles: 0,
      commits: 0,
    });
    vi.mocked(readWorktreeBaseCommit).mockResolvedValue('durable-base');
    vi.mocked(findProjectRootForWorktree).mockResolvedValue(
      path.join(temporaryRoot, 'repo'),
    );
    const sourceCommonDir = path.join(temporaryRoot, 'repo', '.git');
    vi.mocked(resolveGitRepositoryLayout).mockImplementation(async (cwd) => ({
      worktreeRoot:
        cwd === originalCwd
          ? path.join(temporaryRoot, 'repo')
          : path.dirname(path.dirname(worktreePath)),
      gitDir: sourceCommonDir,
      commonDir: sourceCommonDir,
      isWorktree: cwd !== originalCwd,
    }));
  });

  afterEach(async () => {
    setCwdChangedCallback(null);
    resetForTest(processCwd);
    if (process.cwd() !== processCwd) {
      process.chdir(processCwd);
    }
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  });

  // 【補足】以下 2 つ: 前の worktree の所有権引き継ぎ（pendingOwnerReleasePath）が未解決で、解放を
  // 再試行しても失敗する場合、leave/finalize を拒否し、null（worktree なし）を記録しないこと。
  // null を記録するとマーカーごと消え、前の worktree の解放を二度と再試行できなくなる。
  it('does not clear an unresolved owner handoff while leaving a worktree', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = {
      ...makeActiveWorktreeSettings(worktreePath, originalCwd),
      pendingOwnerReleasePath: path.join(temporaryRoot, 'previous-worktree'),
    };
    state.worktreeSettings = settings;
    const record = vi.fn().mockResolvedValue(undefined);
    vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
      'unavailable',
    );
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(/owner handoff/i);

    expect(record).not.toHaveBeenCalledWith(null);
    expect(state.worktreeSettings).toBe(settings);
  });

  it('does not finalize a worktree while an owner handoff is unresolved', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    state.worktreeSettings = {
      ...makeActiveWorktreeSettings(worktreePath, originalCwd),
      pendingOwnerReleasePath: path.join(temporaryRoot, 'previous-worktree'),
    };
    const record = vi.fn().mockResolvedValue(undefined);
    vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
      'unavailable',
    );

    await expect(
      worktreeSessionService.finalize(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(/owner handoff/i);

    expect(record).not.toHaveBeenCalledWith(null);
  });

  // 【補足】keep の正常系: worktree は削除せず、Config を元の cwd に戻し、null を記録し、
  // 所有権を解放する（releaseWorktreeOwnership の第 3 引数 false は allowHookDirectory=false。
  // git worktree なのでフック方式用の所有者情報の置き場所は使わない）。
  it('leaves with keep by returning to the original runtime and persisting null without deleting the checkout', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi.fn().mockResolvedValue(undefined);
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'keep' },
      ),
    ).resolves.toMatchObject({ action: 'keep', worktreePath: settings.path });

    expect(cleanupWorktreeSession).not.toHaveBeenCalled();
    expect(state.worktreeSettings).toBeUndefined();
    expect(state.workingDir).toBe(originalCwd);
    expect(record).toHaveBeenCalledWith(null);
    expect(releaseWorktreeOwnership).toHaveBeenCalledWith(
      settings.path,
      'session-1',
      false,
    );
  });

  // 【補足】remove の正常系: 永続化された基準コミット（durable-base）で変更数を確認し、
  // cleanupWorktreeSession で削除してから null を記録する。
  it('leaves with remove only after clean ownership validation, then persists null', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi.fn().mockResolvedValue(undefined);
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'remove', force: false },
      ),
    ).resolves.toMatchObject({ action: 'remove', worktreePath: settings.path });

    expect(countWorktreeChanges).toHaveBeenCalledWith(
      settings.path,
      'durable-base',
    );
    expect(cleanupWorktreeSession).toHaveBeenCalledWith(
      {
        worktreeSettings: settings,
        currentSessionId: 'session-1',
        force: false,
      },
      undefined,
    );
    expect(state.worktreeSettings).toBeUndefined();
    expect(record).toHaveBeenCalledWith(null);
  });

  // 【補足】attached（既存 worktree に入っただけで所有者ではない）状態では、force: true でも remove を拒否し、
  // 記録も削除もしないこと（他人の worktree を消さないため）。
  it('fails closed for an attached worktree before writing or deleting', async () => {
    const { config, state } = createRuntimeConfig(worktreePath);
    const settings = {
      ...makeActiveWorktreeSettings(worktreePath, originalCwd),
      lifecycle: 'attached' as const,
      sessionId: undefined,
    };
    state.worktreeSettings = settings;
    const record = vi.fn();

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'remove', force: true },
      ),
    ).rejects.toThrow(/owner/i);

    expect(record).not.toHaveBeenCalled();
    expect(cleanupWorktreeSession).not.toHaveBeenCalled();
  });

  // 【補足】以下 3 つは keep の記録失敗時: 状態・cwd を worktree 側に戻し、FileHistory スナップショットを保持し、
  // cwd 変更の通知もしないこと（transcript と実態の食い違いを防ぐ）。
  it('rolls keep runtime state back when the null state cannot be persisted', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: vi
            .fn()
            .mockRejectedValue(new Error('JSONL unavailable')),
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(state.worktreeSettings).toBe(settings);
    expect(state.workingDir).toBe(worktreePath);
    expect(process.cwd()).toBe(worktreePath);
  });

  it('retains FileHistory snapshots when keep persistence fails', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    const manager = new FileHistoryManager({
      cwd: worktreePath,
      sessionId: 'session-1',
    });
    await manager.makeSnapshot('before-keep');
    state.worktreeSettings = settings;
    state.fileHistoryManager = manager;
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: vi
            .fn()
            .mockRejectedValue(new Error('JSONL unavailable')),
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(manager.getSnapshots()).toMatchObject([
      { messageId: 'before-keep', cwd: worktreePath },
    ]);
  });

  it('does not notify the owning session when keep persistence fails', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const observer = vi.mocked(config.getHookSystem()!.onCwdChanged);
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: vi
            .fn()
            .mockRejectedValue(new Error('JSONL unavailable')),
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(observer).not.toHaveBeenCalled();
  });

  // 【補足】remove の手順は 1) pendingExit: true を記録 2) 削除 3) null を記録。2 で git が削除を拒否したら、
  // ランタイムを worktree に戻し、transcript にも通常の worktree 状態（pendingExit なし）を記録し直す。
  it('restores worktree runtime and state if removal is rejected after recording exit intent', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi.fn().mockResolvedValue(undefined);
    vi.mocked(cleanupWorktreeSession).mockResolvedValue({
      removed: false,
      reason: 'cleanup-failed',
      message: 'git refused',
    });
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'remove', force: false },
      ),
    ).rejects.toThrow(/git refused/);

    expect(state.worktreeSettings).toBe(settings);
    expect(state.workingDir).toBe(worktreePath);
    expect(record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ pendingExit: true }),
    );
    expect(record).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ worktreeCwd: worktreePath }),
    );
  });

  // 【補足】削除も巻き戻しの記録も失敗した場合、transcript には pendingExit: true が残る。
  // これは「退出途中だった」という復旧可能な記録で、次回の enter/restore で処理を続けられる
  // （enter テストの pendingExit のケース参照）。所有権はまだ解放しない。エラーには両方の原因を含める。
  it('preserves recoverable exit intent when removal and rollback persistence both fail', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('state recovery unavailable'));
    vi.mocked(cleanupWorktreeSession).mockResolvedValue({
      removed: false,
      reason: 'cleanup-failed',
      message: 'remove hook failed',
    });
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'remove', force: false },
      ),
    ).rejects.toThrow(/remove hook failed.*state recovery unavailable/);

    expect(state.worktreeSettings).toBe(settings);
    expect(state.workingDir).toBe(worktreePath);
    expect(record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ pendingExit: true }),
    );
    expect(releaseWorktreeOwnership).not.toHaveBeenCalled();
  });

  // 【補足】worktreeCwd が worktree の外（元の cwd）を指す不整合な設定では、git の変更調査を行わず、
  // changedFiles/commits を null（不明）、owner: false として返す。誤ったディレクトリで git を実行しないため。
  it('does not inspect Git changes when worktree runtime paths are invalid', async () => {
    const { config, state } = createRuntimeConfig(worktreePath);
    state.worktreeSettings = {
      ...makeActiveWorktreeSettings(worktreePath, originalCwd),
      worktreeCwd: originalCwd,
    };
    const record = vi.fn().mockResolvedValue(undefined);

    await expect(
      worktreeSessionService.finalize(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'inspect' },
      ),
    ).resolves.toMatchObject({
      action: 'inspect',
      changedFiles: null,
      commits: null,
      owner: false,
    });

    expect(countWorktreeChanges).not.toHaveBeenCalled();
  });

  // 【補足】keep でも所有権の解放は pendingExit 記録の後に行う。解放失敗＋巻き戻し記録失敗のときは
  // pendingExit: true を残し、worktree 内にとどまった状態で、両方の原因を含むエラーを投げる。
  it('keeps the checkout recoverable when owner release and rollback persistence both fail', async () => {
    const { config, state } = createRuntimeConfig(worktreePath, [worktreePath]);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('state recovery unavailable'));
    vi.mocked(releaseWorktreeOwnership).mockResolvedValue(false);
    resetForTest(worktreePath);
    process.chdir(worktreePath);

    await expect(
      worktreeSessionService.leave(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        { action: 'keep' },
      ),
    ).rejects.toThrow(
      /Failed to release worktree ownership.*state recovery unavailable/,
    );

    expect(state.worktreeSettings).toBe(settings);
    expect(state.workingDir).toBe(worktreePath);
    expect(record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ pendingExit: true }),
    );
  });

  // 【補足】finalize（セッション終了時）の 3 アクションを順に確認する:
  //   - inspect: 変更数を返すだけで記録・削除なし
  //   - keep: worktree 状態を transcript に残したまま（次回再開時に同じ worktree に戻れるよう）何も記録しない
  //   - remove: 削除後に null を記録し、Config と process.cwd() を元のディレクトリに戻す
  it('keeps finalized worktree state, inspects without side effects, and clears state only after finalize remove', async () => {
    const { config, state } = createRuntimeConfig(worktreePath);
    const settings = makeActiveWorktreeSettings(worktreePath, originalCwd);
    state.worktreeSettings = settings;
    const record = vi.fn().mockResolvedValue(undefined);
    const context = {
      config,
      sessionId: 'session-1',
      phase: 'runtime' as const,
      recordWorktreeState: record,
    };

    await expect(
      worktreeSessionService.finalize(context, { action: 'inspect' }),
    ).resolves.toMatchObject({
      action: 'inspect',
      changedFiles: 0,
      commits: 0,
    });
    expect(record).not.toHaveBeenCalled();
    expect(cleanupWorktreeSession).not.toHaveBeenCalled();

    await expect(
      worktreeSessionService.finalize(context, { action: 'keep' }),
    ).resolves.toMatchObject({ action: 'keep' });
    expect(record).not.toHaveBeenCalled();

    await expect(
      worktreeSessionService.finalize(context, {
        action: 'remove',
        force: false,
      }),
    ).resolves.toMatchObject({ action: 'remove' });
    expect(record).toHaveBeenCalledWith(null);
    expect(state).toMatchObject({
      targetDir: originalCwd,
      workingDir: originalCwd,
      worktreeSettings: undefined,
    });
    expect(process.cwd()).toBe(originalCwd);
  });
});
