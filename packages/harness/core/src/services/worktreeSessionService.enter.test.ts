/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeSessionService.enter（prepare 済みの worktree に実際に
// セッションを切り替える処理）の単体テスト。enter は次をまとめて「全部成功か、元に戻すか」で行う:
//   1. worktree の所有権（owner）を claim する（worktree 内の所有者ファイルに sessionId を記録）
//   2. Config の作業ディレクトリ（targetDir/workingDir）とワークスペースディレクトリ一覧を差し替える
//   3. Shell.ts の cwd と process.cwd()（process.chdir）を worktreeCwd に移す
//   4. transcript（会話履歴 JSONL）に worktree 状態を記録する（recordWorktreeState）
//   5. フックシステムへ cwd 変更を通知し、ワークスペース依存のサービスを更新する
// 途中で失敗したら状態を巻き戻し（rollback）、新しく作った worktree は補償処理で削除する。
// 別の worktree から切り替える場合は、前の worktree の所有権を「引き継ぎ（handoff）」として解放する。
// worktreeService / worktree-owner-state / gitUtils はモック、Config は test-utils/worktreeSession.ts の
// createRuntimeConfig（状態を観察できる偽 Config）を使う。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  cleanupCreatedWorktreeForSession,
  cleanupWorktreeSession,
  countWorktreeChanges,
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
import {
  currentCwdForTest,
  getOriginalCwd,
  resetForTest,
  setCwdChangedCallback,
} from '../utils/Shell.js';
import type {
  PreparedWorktree,
  WorktreeSettings,
} from './worktree/contracts.js';
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn(actual.stat),
  };
});

// 【補足】モックの中身は test-utils/worktreeSession.ts の共通ファクトリで作る（enter/leave/restore 等の
// テストファイル間でモック構成をそろえるため）。vi.mock のファクトリは巻き上げられるので、
// ファクトリ内で動的 import（await import(...)）している。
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

// 【補足】prepare() の結果（PreparedWorktree）を直接組み立てるヘルパー。worktreeCwd は
// <worktree>/apps/desktop を想定し、2 階層上を worktree のルート（path）とする。
// created=true なら「このセッションが新規作成した」、false なら「既存 worktree に入る」。
// preparedForSessionId は「どのセッション用に準備したか」で、enter 時に照合される。
function makePreparedWorktree(
  worktreeCwd: string,
  originalCwd: string,
  sessionId = 'session-1',
  created = true,
): PreparedWorktree {
  const worktreePath = path.dirname(path.dirname(worktreeCwd));
  return {
    settings: {
      name: 'feature',
      path: worktreePath,
      worktreeCwd,
      baseSha: 'base-sha',
      originalCwd,
      worktreeBranch: 'worktree-feature',
      originalBranch: 'main',
      enteredExisting: !created,
    },
    created,
    preparedForSessionId: sessionId,
  } as PreparedWorktree;
}

// 【補足】「既に別の worktree に入っている」状態（現在アクティブな WorktreeSettings）を作るヘルパー。
// worktree 間の切り替えテストで、切り替え前の状態として使う。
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

describe('WorktreeSessionService.enter', () => {
  let temporaryRoot: string;
  let originalCwd: string;
  let worktreePath: string;
  let processCwd: string;

  // 【補足】準備内容:
  //   - 一時ディレクトリに repo/apps/desktop（元の cwd）と worktree/apps/desktop（入り先）を作る
  //   - Shell.ts の cwd 状態と process.cwd() を元の cwd にそろえる
  //   - 所有権関連のモックは既定で「成功」（claim 成功・自セッション所有・解放成功）にする
  //   - resolveGitRepositoryLayout は、元の cwd ならメインリポジトリ、それ以外なら linked worktree と答える
  // afterEach では process.cwd() と Shell 状態を元に戻す（他テストへの影響を防ぐため）。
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

  // 【補足】正常系。enter 成功時に、所有権 claim・Config 状態・Shell/プロセスの cwd・transcript 記録が
  // すべて worktree を指していることを確認する。ワークスペース一覧では元の cwd だけが worktreeCwd に
  // 置き換わり、無関係な追加ディレクトリ（shared）はそのまま残る。
  it('claims the fresh owner, installs complete settings, switches to worktreeCwd, and persists before succeeding', async () => {
    const { config, state } = createRuntimeConfig(originalCwd, [
      originalCwd,
      path.join(temporaryRoot, 'shared'),
    ]);
    const record = vi.fn().mockResolvedValue(undefined);

    const settings = await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: record,
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(claimWorktreeOwnership).toHaveBeenCalledWith(
      path.dirname(path.dirname(worktreePath)),
      'session-1',
      undefined,
      'test-claim',
    );
    expect(settings).toMatchObject({
      path: path.dirname(path.dirname(worktreePath)),
      worktreeCwd: worktreePath,
      lifecycle: 'owner',
      sessionId: 'session-1',
    });
    expect(state).toMatchObject({
      targetDir: worktreePath,
      workingDir: worktreePath,
      worktreeSettings: settings,
    });
    expect(state.workspaceDirectories).toEqual([
      worktreePath,
      path.join(temporaryRoot, 'shared'),
    ]);
    expect(currentCwdForTest()).toBe(worktreePath);
    expect(getOriginalCwd()).toBe(worktreePath);
    expect(process.cwd()).toBe(worktreePath);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: path.dirname(path.dirname(worktreePath)),
        worktreeCwd: worktreePath,
        lifecycle: 'owner',
      }),
    );
  });

  // 【補足】前回の worktree 退出（pendingExit: true）が transcript 上で未完了のまま残っている場合のテスト。
  // 次の enter の前に、前回の所有権解放と「退出完了（null）」の記録を済ませる必要がある。
  //   - settled: 解放も記録も成功 → enter 成功（最初の record 呼び出しが null での確定）
  //   - owner-unavailable: 所有権の解放ができない → enter 失敗
  //   - confirmation-failed: null の記録（退出の確定）に失敗 → enter 失敗
  // 失敗時は transcript の pendingExit を消さず（後で再試行できるように）、ランタイム状態も変えず、
  // 新しく作った worktree は補償処理で片付けることを確認する。
  // appendState は JSONL ファイルに worktree-state 行を追記し、本物の transcript 読み込み（loadIndex）で
  // 状態を確認できるようにしている。
  it.each(['settled', 'owner-unavailable', 'confirmation-failed'] as const)(
    'preserves a pending exit until its owner and confirmation are settled before another enter: %s',
    async (outcome) => {
      const { config, state } = createRuntimeConfig(originalCwd);
      const pendingExit: TranscriptWorktreeSession = {
        sessionId: 'session-1',
        originalCwd,
        worktreePath: path.join(temporaryRoot, 'previous-worktree'),
        worktreeName: 'previous',
        lifecycle: 'owner',
        pendingExit: true,
      };
      await fs.mkdir(pendingExit.worktreePath);
      const sessionPath = config.getActiveSessionTranscriptPath();
      const appendState = async (
        worktreeSession: TranscriptWorktreeSession | null,
      ) => {
        await fs.appendFile(
          sessionPath,
          JSON.stringify({
            type: 'worktree-state',
            sessionId: 'session-1',
            worktreeSession,
          }) + '\n',
        );
      };
      await appendState(pendingExit);
      const record = vi.fn(
        async (worktreeSession: TranscriptWorktreeSession | null) => {
          if (worktreeSession === null && outcome === 'confirmation-failed') {
            throw new Error('Exit confirmation unavailable');
          }
          await appendState(worktreeSession);
        },
      );
      vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
        outcome === 'owner-unavailable' ? 'unavailable' : 'released',
      );

      const enter = worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        makePreparedWorktree(worktreePath, originalCwd),
      );
      if (outcome === 'settled') {
        await expect(enter).resolves.toMatchObject({
          worktreeCwd: worktreePath,
        });
        expect(releaseWorktreeOwnershipForHandoff).toHaveBeenCalledWith(
          pendingExit.worktreePath,
          'session-1',
          originalCwd,
          false,
        );
        expect(record).toHaveBeenNthCalledWith(1, null, true);
      } else {
        await expect(enter).rejects.toThrow(/unavailable/i);
        const index = await config
          .getTranscriptStore()
          .repository()
          .loadIndex(sessionPath);
        expect(index?.metadata.worktreeSessions.get('session-1')).toEqual(
          pendingExit,
        );
        expect(state.worktreeSettings).toBeUndefined();
        expect(state.workingDir).toBe(originalCwd);
        expect(claimWorktreeOwnership).not.toHaveBeenCalled();
        expect(cleanupCreatedWorktreeForSession).toHaveBeenCalled();
      }
    },
  );

  // 【補足】所有権の claim が「別セッションが所有している」「確認できない」で失敗した場合、
  // worktree に入らず、かつ補償処理（削除）もしないこと。他セッションの worktree を消してしまう
  // 危険があるため。transcript には null（worktree なし）を記録し直す。
  it.each(['owned-by-another-session', 'unavailable'] as const)(
    'does not enter or compensate a checkout after an unsafe owner claim: %s',
    async (ownership) => {
      const { config, state } = createRuntimeConfig(originalCwd);
      vi.mocked(claimWorktreeOwnership).mockResolvedValue(ownership);
      const record = vi.fn();
      await expect(
        worktreeSessionService.enter(
          {
            config,
            sessionId: 'session-1',
            phase: 'runtime',
            recordWorktreeState: record,
          },
          makePreparedWorktree(worktreePath, originalCwd),
        ),
      ).rejects.toThrow(/ownership|owned by another/i);
      expect(state.workingDir).toBe(originalCwd);
      expect(record).toHaveBeenLastCalledWith(null);
      expect(cleanupCreatedWorktreeForSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】process.chdir が失敗した場合、Config・cwd・FileHistory（ファイル変更の巻き戻し用スナップショット）が
  // 元のまま残り、transcript にも何も書かれないこと。実装は失敗しうる chdir を最初に行い、
  // 部分的に状態を書き換えた後で失敗することを避けている（worktreeSessionService.ts のコメント参照）。
  it('preserves the original runtime and snapshots when process chdir fails', async () => {
    const { config, state } = createRuntimeConfig(originalCwd);
    const manager = new FileHistoryManager({
      cwd: originalCwd,
      sessionId: 'session-1',
    });
    await manager.makeSnapshot('before-entry');
    state.fileHistoryManager = manager;
    const chdir = vi.spyOn(process, 'chdir');
    chdir.mockImplementationOnce(() => {
      throw new Error('chdir failed');
    });
    const record = vi.fn();
    try {
      await expect(
        worktreeSessionService.enter(
          {
            config,
            sessionId: 'session-1',
            phase: 'runtime',
            recordWorktreeState: record,
          },
          makePreparedWorktree(worktreePath, originalCwd),
        ),
      ).rejects.toThrow(/chdir failed/);
      expect(state.workingDir).toBe(originalCwd);
      expect(state.worktreeSettings).toBeUndefined();
      expect(process.cwd()).toBe(originalCwd);
      expect(manager.getSnapshots()).toMatchObject([
        { messageId: 'before-entry', cwd: originalCwd },
      ]);
      expect(record).not.toHaveBeenCalled();
    } finally {
      chdir.mockRestore();
    }
  });

  // 【補足】cwd 変更をフックシステム（onCwdChanged）に 1 回だけ通知すること。CwdChanged フックを
  // 登録したユーザーや、cwd に依存する機能がこの通知で追従する。
  it('notifies the owning session when entering a worktree', async () => {
    const { config } = createRuntimeConfig(originalCwd);
    const record = vi.fn().mockResolvedValue(undefined);
    const observer = vi.mocked(config.getHookSystem()!.onCwdChanged);

    await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: record,
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(observer).toHaveBeenCalledExactlyOnceWith(
      originalCwd,
      worktreePath,
    );
  });

  // 【補足】作業ルートに結び付いたサービス（ファイル探索・git 状態など【推測】）を新しいルートで作り直すこと。
  it('refreshes runtime-root-bound services after entering a worktree', async () => {
    const { config } = createRuntimeConfig(originalCwd);

    await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: vi.fn().mockResolvedValue(undefined),
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(config.refreshRuntimeWorkspaceServices).toHaveBeenCalledOnce();
  });

  // 【補足】worktree A から worktree B へ切り替えるとき、ワークスペース一覧から A の作業ディレクトリと
  // A の配下にあるディレクトリ（packages）を取り除き、A と無関係な外部ディレクトリ（shared）は残すこと。
  // A の配下を残すと、エージェントが切り替え後も古い worktree のファイルを触れてしまう。
  it('removes a previous worktree and its nested workspace directories when entering another worktree', async () => {
    const previousWorktreeCwd = path.join(
      temporaryRoot,
      'previous-worktree',
      'apps',
      'desktop',
    );
    const previousNestedDirectory = path.join(previousWorktreeCwd, 'packages');
    const externalDirectory = path.join(temporaryRoot, 'shared');
    await fs.mkdir(previousNestedDirectory, { recursive: true });
    await fs.mkdir(externalDirectory, { recursive: true });
    const previousSettings = makeActiveWorktreeSettings(
      await fs.realpath(previousWorktreeCwd),
      originalCwd,
    );
    const canonicalPreviousNestedDirectory = await fs.realpath(
      previousNestedDirectory,
    );
    const canonicalExternalDirectory = await fs.realpath(externalDirectory);
    const { config, state } = createRuntimeConfig(previousSettings.worktreeCwd, [
      previousSettings.worktreeCwd,
      canonicalPreviousNestedDirectory,
      canonicalExternalDirectory,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousSettings.worktreeCwd);
    process.chdir(previousSettings.worktreeCwd);

    await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: vi.fn().mockResolvedValue(undefined),
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(state.workspaceDirectories).toEqual([
      worktreePath,
      canonicalExternalDirectory,
    ]);
  });

  // 【補足】session-1 用に prepare した結果を session-2 が enter しようとしたら、状態を変える前に拒否する。
  it('rejects a prepared worktree from another session before changing runtime state', async () => {
    const { config, state } = createRuntimeConfig(originalCwd);

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-2',
          phase: 'runtime',
          recordWorktreeState: vi.fn(),
        },
        makePreparedWorktree(worktreePath, originalCwd, 'session-1'),
      ),
    ).rejects.toThrow(/different session/i);

    expect(claimWorktreeOwnership).not.toHaveBeenCalled();
    expect(state.workingDir).toBe(originalCwd);
    expect(process.cwd()).toBe(originalCwd);
  });

  // 【補足】transcript への記録（JSONL 書き込み）が失敗した場合のロールバック。記録は所有権 claim より
  // 先に行われるので claim も解放も呼ばれず、Config・Shell・process の cwd がすべて元に戻り、
  // 新規作成した worktree は cleanupCreatedWorktreeForSession で削除される。
  // 記録できないまま worktree に入ると、セッション再開時に worktree の存在を復元できなくなるため。
  it('rolls runtime state back without claiming ownership when immediate persistence fails', async () => {
    const { config, state } = createRuntimeConfig(originalCwd);
    const record = vi.fn().mockRejectedValue(new Error('JSONL unavailable'));

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(state).toMatchObject({
      targetDir: originalCwd,
      workingDir: originalCwd,
      worktreeSettings: undefined,
      workspaceDirectories: [originalCwd],
    });
    expect(currentCwdForTest()).toBe(originalCwd);
    expect(getOriginalCwd()).toBe(originalCwd);
    expect(process.cwd()).toBe(originalCwd);
    expect(claimWorktreeOwnership).not.toHaveBeenCalled();
    expect(releaseWorktreeOwnership).not.toHaveBeenCalled();
    expect(cleanupCreatedWorktreeForSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: path.dirname(path.dirname(worktreePath)),
      }),
      originalCwd,
      undefined,
    );
  });

  it('retains FileHistory snapshots when entry persistence fails', async () => {
    const { config, state } = createRuntimeConfig(originalCwd);
    const manager = new FileHistoryManager({
      cwd: originalCwd,
      sessionId: 'session-1',
    });
    await manager.makeSnapshot('before-entry');
    state.fileHistoryManager = manager;

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: vi
            .fn()
            .mockRejectedValue(new Error('JSONL unavailable')),
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(manager.getSnapshots()).toMatchObject([
      { messageId: 'before-entry', cwd: originalCwd },
    ]);
  });

  // 【補足】最悪ケース: 状態の記録後に所有権 claim が失敗し、さらに巻き戻し（null の記録）も失敗した場合。
  // transcript には worktree 状態が残っているため、ランタイムだけ元に戻すと記録と実態が食い違う。
  // そこで worktree に入ったまま成功扱いで返し、entryWarning（「checkout retained」等の警告）で
  // 呼び出し側に知らせる。worktree の削除や所有権の解放はしない。
  it('reports partial success when ownership and rollback persistence both fail', async () => {
    const { config, state } = createRuntimeConfig(originalCwd);
    const observer = vi.mocked(config.getHookSystem()!.onCwdChanged);
    let persisted: TranscriptWorktreeSession | null = null;
    vi.mocked(claimWorktreeOwnership).mockResolvedValue('unavailable');
    const record = vi.fn(async (next: TranscriptWorktreeSession | null) => {
      if (!next) throw new Error('Rollback write unavailable');
      persisted = next;
    });
    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).resolves.toMatchObject({
      path: path.dirname(path.dirname(worktreePath)),
      entryWarning: expect.stringMatching(/checkout retained/i),
    });

    expect(persisted).toMatchObject({ worktreeCwd: worktreePath });
    expect(state.workingDir).toBe(worktreePath);
    expect(observer).toHaveBeenCalledWith(originalCwd, worktreePath);
    expect(releaseWorktreeOwnership).not.toHaveBeenCalled();
    expect(cleanupCreatedWorktreeForSession).not.toHaveBeenCalled();
  });

  it('does not notify the owning session when entry persistence fails', async () => {
    const { config } = createRuntimeConfig(originalCwd);
    const observer = vi.mocked(config.getHookSystem()!.onCwdChanged);

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: vi
            .fn()
            .mockRejectedValue(new Error('JSONL unavailable')),
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).rejects.toThrow(/JSONL unavailable/);

    expect(observer).not.toHaveBeenCalled();
  });

  // 【補足】worktree A → B 切り替え時の所有権引き継ぎ（handoff）の順序を検証する:
  //   1. B の状態を「pendingOwnerReleasePath: A（A の解放待ち）」付きで transcript に記録
  //   2. A の所有権を解放（releaseWorktreeOwnershipForHandoff）
  //   3. pendingOwnerReleasePath を外した B の状態を記録し直す
  // invocationCallOrder（vitest が全モック共通で振る呼び出し順の番号）で 1 が 2 より先であることを確認する。
  // 先に記録しておくことで、2 の途中でプロセスが落ちても再開時に A の解放をやり直せる。
  it('writes the new worktree state with a pending previous owner before releasing it', async () => {
    const previousWorktreeDirectory = path.join(
      temporaryRoot,
      'previous-worktree',
      'apps',
      'desktop',
    );
    await fs.mkdir(previousWorktreeDirectory, { recursive: true });
    const previousWorktreeCwd = await fs.realpath(previousWorktreeDirectory);
    const previousSettings = makeActiveWorktreeSettings(
      previousWorktreeCwd,
      originalCwd,
    );
    const { config, state } = createRuntimeConfig(previousWorktreeCwd, [
      previousWorktreeCwd,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousWorktreeCwd);
    process.chdir(previousWorktreeCwd);
    const previousWorktreePath = previousSettings.path;
    const nextWorktreePath = path.dirname(path.dirname(worktreePath));
    const record = vi.fn().mockResolvedValue(undefined);

    const settings = await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: record,
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(record).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        worktreePath: nextWorktreePath,
        pendingOwnerReleasePath: previousWorktreePath,
      }),
    );
    expect(releaseWorktreeOwnershipForHandoff).toHaveBeenCalledWith(
      previousWorktreePath,
      'session-1',
      originalCwd,
    );
    expect(
      record.mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(releaseWorktreeOwnershipForHandoff).mock
        .invocationCallOrder[0]!,
    );
    expect(record).toHaveBeenLastCalledWith(
      expect.not.objectContaining({
        pendingOwnerReleasePath: expect.any(String),
      }),
    );
    expect(settings).not.toHaveProperty('pendingOwnerReleasePath');
  });

  // 【補足】A の解放ができなかった場合、B への切り替え自体は成功させつつ、pendingOwnerReleasePath を
  // 設定と transcript に残す（記録は 1 回だけで、マーカーを消す 2 回目の記録はしない）。後で解放を再試行するため。
  it('retains a durable handoff marker when the previous owner cannot be released', async () => {
    const previousWorktreeDirectory = path.join(
      temporaryRoot,
      'previous-worktree',
      'apps',
      'desktop',
    );
    await fs.mkdir(previousWorktreeDirectory, { recursive: true });
    const previousWorktreeCwd = await fs.realpath(previousWorktreeDirectory);
    const previousSettings = makeActiveWorktreeSettings(
      previousWorktreeCwd,
      originalCwd,
    );
    const { config, state } = createRuntimeConfig(previousWorktreeCwd, [
      previousWorktreeCwd,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousWorktreeCwd);
    process.chdir(previousWorktreeCwd);
    const previousWorktreePath = previousSettings.path;
    vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
      'unavailable',
    );
    const record = vi.fn().mockResolvedValue(undefined);

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).resolves.toMatchObject({
      pendingOwnerReleasePath: previousWorktreePath,
    });

    expect(state.worktreeSettings).toMatchObject({
      pendingOwnerReleasePath: previousWorktreePath,
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        pendingOwnerReleasePath: previousWorktreePath,
      }),
    );
  });

  // 【補足】入り先が既存 worktree（created=false）で、このセッションが所有していない（'not-owned'）場合、
  // lifecycle は 'attached'（削除権限なし）、sessionId は付けない。その場合でも前の worktree の
  // 引き継ぎマーカー（pendingOwnerReleasePath）は記録しておくこと。
  it('keeps an existing destination worktree attached while persisting its previous owner handoff', async () => {
    const previousWorktreeDirectory = path.join(
      temporaryRoot,
      'previous-worktree',
      'apps',
      'desktop',
    );
    await fs.mkdir(previousWorktreeDirectory, { recursive: true });
    const previousWorktreeCwd = await fs.realpath(previousWorktreeDirectory);
    const previousSettings = makeActiveWorktreeSettings(
      previousWorktreeCwd,
      originalCwd,
    );
    const { config, state } = createRuntimeConfig(previousWorktreeCwd, [
      previousWorktreeCwd,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousWorktreeCwd);
    process.chdir(previousWorktreeCwd);
    vi.mocked(inspectWorktreeOwnership).mockImplementation(async (candidate) =>
      candidate === previousSettings.path ? 'owned-by-session' : 'not-owned',
    );
    vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
      'unavailable',
    );
    const record = vi.fn().mockResolvedValue(undefined);

    const settings = await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: record,
      },
      makePreparedWorktree(worktreePath, originalCwd, 'session-1', false),
    );

    expect(settings).toMatchObject({
      lifecycle: 'attached',
      pendingOwnerReleasePath: previousSettings.path,
    });
    expect(settings.sessionId).toBeUndefined();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycle: 'attached',
        pendingOwnerReleasePath: previousSettings.path,
      }),
    );
  });

  // 【補足】既に未解決の引き継ぎ（さらに前の worktree の解放待ち）を抱えたまま再度切り替えようとして、
  // その古い解放も失敗した場合は、切り替えを拒否する。未解決マーカーは 1 つしか保持できないため、
  // 上書きすると古い worktree の解放を永久に忘れてしまう。状態・記録は変えず、新規 worktree は補償削除する。
  it.each(['owner', 'attached'] as const)(
    'preserves an unresolved handoff when switching again from %s',
    async (lifecycle) => {
      const previousCwd = path.join(temporaryRoot, 'previous', 'apps', 'desktop');
      await fs.mkdir(previousCwd, { recursive: true });
      const { config, state } = createRuntimeConfig(previousCwd);
      const previous = {
        ...makeActiveWorktreeSettings(previousCwd, originalCwd),
        lifecycle,
        pendingOwnerReleasePath: path.join(temporaryRoot, 'older-worktree'),
      };
      state.worktreeSettings = previous;
      const record = vi.fn().mockResolvedValue(undefined);
      vi.mocked(releaseWorktreeOwnershipForHandoff).mockResolvedValue(
        'unavailable',
      );
      await expect(
        worktreeSessionService.enter(
          {
            config,
            sessionId: 'session-1',
            phase: 'runtime',
            recordWorktreeState: record,
          },
          makePreparedWorktree(worktreePath, originalCwd),
        ),
      ).rejects.toThrow(/pending.*handoff/i);
      expect(state.worktreeSettings).toEqual(previous);
      expect(record).not.toHaveBeenCalled();
      expect(cleanupCreatedWorktreeForSession).toHaveBeenCalledWith(
        expect.objectContaining({
          worktreePath: path.dirname(path.dirname(worktreePath)),
        }),
        originalCwd,
        undefined,
      );
    },
  );

  // 【補足】未解決の引き継ぎがあっても、その解放に成功すれば切り替えを進める。解放の順序は
  // 「さらに前の worktree（pendingPath）→ 直前の worktree」で、最終的にマーカーは残らない。
  it('settles the earlier handoff before committing another switch', async () => {
    const previousCwd = path.join(temporaryRoot, 'previous', 'apps', 'desktop');
    await fs.mkdir(previousCwd, { recursive: true });
    const { config, state } = createRuntimeConfig(previousCwd);
    const pendingPath = path.join(temporaryRoot, 'older');
    state.worktreeSettings = {
      ...makeActiveWorktreeSettings(previousCwd, originalCwd),
      pendingOwnerReleasePath: pendingPath,
    };
    const record = vi.fn().mockResolvedValue(undefined);
    await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: record,
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );
    expect(
      vi.mocked(releaseWorktreeOwnershipForHandoff).mock.calls.map(
        ([releasedPath]) => releasedPath,
      ),
    ).toEqual([pendingPath, path.dirname(path.dirname(previousCwd))]);
    expect(state.worktreeSettings).not.toHaveProperty(
      'pendingOwnerReleasePath',
    );
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ worktreePath: state.worktreeSettings!.path }),
    );
  });

  // 【補足】旧バージョンで作られたフック方式の worktree（所有者ファイルを持たない）から離れる場合、
  // 所有していない（'not-owned'）のに解放待ちマーカーを作ったり解放処理を呼んだりしないこと。
  it('allows switching away from a legacy hook checkout without inventing ownership', async () => {
    const previousWorktreeDirectory = path.join(
      temporaryRoot,
      'hook-worktree',
      'apps',
      'desktop',
    );
    await fs.mkdir(previousWorktreeDirectory, { recursive: true });
    const previousWorktreeCwd = await fs.realpath(previousWorktreeDirectory);
    const previousSettings: WorktreeSettings = {
      ...makeActiveWorktreeSettings(previousWorktreeCwd, originalCwd),
      hookBased: true,
    };
    const { config, state } = createRuntimeConfig(previousWorktreeCwd, [
      previousWorktreeCwd,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousWorktreeCwd);
    process.chdir(previousWorktreeCwd);
    vi.mocked(inspectWorktreeOwnership).mockResolvedValueOnce('not-owned');

    const settings = await worktreeSessionService.enter(
      {
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: vi.fn().mockResolvedValue(undefined),
      },
      makePreparedWorktree(worktreePath, originalCwd),
    );

    expect(settings.path).toBe(path.dirname(path.dirname(worktreePath)));
    expect(settings.pendingOwnerReleasePath).toBeUndefined();
    expect(releaseWorktreeOwnershipForHandoff).not.toHaveBeenCalled();
  });

  // 【補足】前の worktree の所有状態を確認できない（'unavailable'）場合は、入り先の claim や記録をする前に
  // 切り替えを拒否し、現在の状態をそのまま保つこと。
  it('refuses a switch before claiming the destination when previous ownership cannot be verified', async () => {
    const previousWorktreeDirectory = path.join(
      temporaryRoot,
      'previous-worktree',
      'apps',
      'desktop',
    );
    await fs.mkdir(previousWorktreeDirectory, { recursive: true });
    const previousWorktreeCwd = await fs.realpath(previousWorktreeDirectory);
    const previousSettings = makeActiveWorktreeSettings(
      previousWorktreeCwd,
      originalCwd,
    );
    const { config, state } = createRuntimeConfig(previousWorktreeCwd, [
      previousWorktreeCwd,
    ]);
    state.worktreeSettings = previousSettings;
    resetForTest(previousWorktreeCwd);
    process.chdir(previousWorktreeCwd);
    vi.mocked(inspectWorktreeOwnership).mockResolvedValue('unavailable');
    const record = vi.fn().mockResolvedValue(undefined);

    await expect(
      worktreeSessionService.enter(
        {
          config,
          sessionId: 'session-1',
          phase: 'runtime',
          recordWorktreeState: record,
        },
        makePreparedWorktree(worktreePath, originalCwd),
      ),
    ).rejects.toThrow(/verify previous worktree ownership/i);

    expect(claimWorktreeOwnership).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(state.worktreeSettings).toBe(previousSettings);
    expect(state.workingDir).toBe(previousWorktreeCwd);
  });
});
