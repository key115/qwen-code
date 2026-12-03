/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeSessionService.ts（セッションと worktree の結び付けを管理する
// サービス）のうち、次の 2 つを単体テストする。
//   1. transcript（会話履歴 JSONL）に保存する worktree 状態への変換
//      （toTranscriptWorktreeSession / toAttachedForkWorktreeSession / recordInitialWorktreeTranscriptState）
//   2. worktreeSessionService.prepare: 「worktree を作る(create)/既存に入る(attach)」要求を検証し、
//      作業ディレクトリ（worktreeCwd）などの WorktreeSettings を組み立てる準備段階
// worktreeService.js の git 操作はモックし、パス解決（realpath・シンボリックリンク判定）は
// 一時ディレクトリ上の本物のファイルシステムで検証する。enter/leave/restore/所有権は別ファイル
// （worktreeSessionService.*.test.ts）でテストされる。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FatalConfigError } from '../utils/errors.js';
import {
  cleanupCreatedWorktreeForSession,
  createWorktreeForSession,
  findProjectRootForWorktree,
  resolveExistingWorktreeForSession,
  WorktreeRepositoryNotFoundError,
} from './worktreeService.js';
import {
  recordInitialWorktreeTranscriptState,
  toAttachedForkWorktreeSession,
  toTranscriptWorktreeSession,
  worktreeSessionService,
} from './worktreeSessionService.js';

// 【補足】stat だけを「本物を呼ぶ vi.fn」で包む。挙動は本物のままだが、必要なら個々のテストで
// 失敗を注入したり呼び出しを検査したりできる。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: vi.fn(actual.stat),
  };
});

// 【補足】worktreeService.js のうち git を伴う作成・削除・検出の関数だけをモックし、他（純粋な関数等）は本物を使う。
vi.mock('./worktreeService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worktreeService.js')>();
  return {
    ...actual,
    cleanupCreatedWorktreeForSession: vi.fn(),
    createWorktreeForSession: vi.fn(),
    cleanupWorktreeSession: vi.fn(),
    countWorktreeChanges: vi.fn(),
    findProjectRootForWorktree: vi.fn(),
    resolveExistingWorktreeForSession: vi.fn(),
  };
});

// 本组只验证映射与创建失败补偿；跨进程预占由真实 Git 集成用例覆盖。
// （中国語の訳）このテスト群が検証するのはパスの対応付け（mapping）と作成失敗時の補償処理だけ。
// プロセスをまたいだ予約（reservation: 同じ worktree を複数プロセスが同時に作らないための仕組み）は
// 本物の Git を使う統合テストで扱うので、ここでは何もしない関数に置き換える。
vi.mock('./worktree/creationReservation.js', () => ({
  addWorktreeReservation: async () => {},
}));

// 【補足】WorktreeSettings（実行時の設定）から TranscriptWorktreeSession（JSONL に保存し、
// セッション再開時に復元する状態）への射影（projection）を検証する。
//   - baseSha は originalHeadCommit として保存（変更有無の判定基準）。空なら項目自体を省略
//   - worktreeCwd（worktree 内の作業サブディレクトリ）は保持
//   - pendingOwnerReleasePath（所有権の解放が未完了の旧 worktree）も保持し、再開時に処理を続けられるようにする
//   - fork（会話の分岐）では lifecycle を 'attached' に格下げし、親セッションの削除権限を引き継がない
//   - 新規の通常セッションでは「worktree なし」を明示する null を記録する
describe('Worktree transcript state projection', () => {
  it('uses the startup base SHA and keeps worktreeCwd', () => {
    expect(
      toTranscriptWorktreeSession(
        {
          name: 'feature-x',
          path: '/workspace/demo/.qwen/worktrees/feature-x',
          worktreeCwd:
            '/workspace/demo/.qwen/worktrees/feature-x/apps/desktop',
          baseSha: 'startup-base-sha',
          originalCwd: '/workspace/demo',
          lifecycle: 'owner',
        },
        'session-wt-1',
      ),
    ).toMatchObject({
      originalHeadCommit: 'startup-base-sha',
      sessionId: 'session-wt-1',
      worktreeCwd:
        '/workspace/demo/.qwen/worktrees/feature-x/apps/desktop',
    });
  });

  it('omits a clean baseline that is unavailable', () => {
    expect(
      toTranscriptWorktreeSession(
        {
          name: 'hook-worktree',
          path: '/workspace/hook-worktree',
          worktreeCwd: '/workspace/hook-worktree/apps/desktop',
          baseSha: '',
          originalCwd: '/workspace/demo',
          lifecycle: 'owner',
          hookBased: true,
        },
        'session-wt-1',
      ),
    ).not.toHaveProperty('originalHeadCommit');
  });

  it('keeps a pending owner release marker in the transcript state', () => {
    expect(
      toTranscriptWorktreeSession(
        {
          name: 'feature-b',
          path: '/workspace/demo/.qwen/worktrees/feature-b',
          worktreeCwd:
            '/workspace/demo/.qwen/worktrees/feature-b/apps/desktop',
          baseSha: 'startup-base-sha',
          originalCwd: '/workspace/demo',
          lifecycle: 'owner',
          pendingOwnerReleasePath:
            '/workspace/demo/.qwen/worktrees/feature-a',
        },
        'session-wt-1',
      ),
    ).toMatchObject({
      pendingOwnerReleasePath:
        '/workspace/demo/.qwen/worktrees/feature-a',
    });
  });

  it('keeps worktreeCwd but downgrades a fork to attached', () => {
    expect(
      toAttachedForkWorktreeSession(
        {
          name: 'feature-x',
          path: '/workspace/demo/.qwen/worktrees/feature-x',
          worktreeCwd:
            '/workspace/demo/.qwen/worktrees/feature-x/apps/desktop',
          baseSha: 'abc123def',
          originalCwd: '/workspace/demo/apps/desktop',
          lifecycle: 'owner',
          sessionId: 'source-session',
        },
        'fork-session',
      ),
    ).toMatchObject({
      sessionId: 'fork-session',
      lifecycle: 'attached',
      worktreeCwd:
        '/workspace/demo/.qwen/worktrees/feature-x/apps/desktop',
    });
  });

  it('records explicit null for a new ordinary session', async () => {
    const recordWorktreeState = vi.fn().mockResolvedValue(undefined);

    await recordInitialWorktreeTranscriptState(
      {
        getSessionId: () => 'session-plain-1',
        getWorktreeSettings: () => undefined,
      },
      { recordWorktreeState },
    );

    expect(recordWorktreeState).toHaveBeenCalledWith(null);
  });
});

// 【補足】prepare は worktree へ切り替える前の準備段階（状態はまだ変更しない）。主な検証点:
//   - 作成は常にチェックアウトのルートで行い、元の cwd がサブディレクトリ（apps/desktop）なら
//     worktree 内の対応するサブディレクトリを worktreeCwd にする
//   - git 管理外でも WorktreeCreate フックがあれば作成でき、無ければ WorktreeRepositoryNotFoundError
//   - 元の cwd がチェックアウト外、対応先がシンボリックリンクで worktree 外を指す、または存在しない場合は拒否
//   - 新規作成した後に検証で失敗したら、作った worktree を cleanupCreatedWorktreeForSession で片付ける（補償処理）
//   - attach（既存 worktree に入る）では created: false とし、作成したとは主張しない（=削除権限を持たない）
describe('WorktreeSessionService.prepare', () => {
  let temporaryRoot: string;
  let checkoutRoot: string;
  let worktreePath: string;

  // 【補足】一時ディレクトリに repo/apps/desktop（元のチェックアウト）と worktree/apps/desktop
  // （作成済み worktree の想定）を作り、作成・検出関数のモックはその worktree を返すようにする。
  beforeEach(async () => {
    vi.clearAllMocks();
    temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-prepare-'));
    checkoutRoot = path.join(temporaryRoot, 'repo');
    worktreePath = path.join(temporaryRoot, 'worktree');
    await fs.mkdir(path.join(checkoutRoot, 'apps', 'desktop'), {
      recursive: true,
    });
    await fs.mkdir(path.join(worktreePath, 'apps', 'desktop'), {
      recursive: true,
    });
    vi.mocked(findProjectRootForWorktree).mockResolvedValue(checkoutRoot);
    vi.mocked(createWorktreeForSession).mockResolvedValue({
      worktreePath,
      worktreeName: 'feature',
      originalHeadCommit: 'base-sha',
      created: false,
    });
    vi.mocked(resolveExistingWorktreeForSession).mockResolvedValue({
      worktreePath,
      worktreeName: 'feature',
      originalHeadCommit: 'base-sha',
      enteredExisting: true,
      created: false,
    });
  });

  afterEach(async () => {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  });

  it('creates from the checkout root and uses the worktree root as worktreeCwd', async () => {
    const prepared = await worktreeSessionService.prepare(
      { sessionId: 'session-1' },
      {
        kind: 'create',
        name: 'feature',
        originalCwd: checkoutRoot,
        projectRoot: checkoutRoot,
      },
    );

    expect(prepared.settings.worktreeCwd).toBe(await fs.realpath(worktreePath));
  });

  it('uses the canonical checkout root for creation and maps a project subdirectory', async () => {
    const originalCwd = path.join(checkoutRoot, 'apps', 'desktop');

    const prepared = await worktreeSessionService.prepare(
      { sessionId: 'session-1' },
      {
        kind: 'create',
        name: 'feature',
        originalCwd,
        projectRoot: originalCwd,
      },
    );

    expect(createWorktreeForSession).toHaveBeenCalledWith(
      'feature',
      await fs.realpath(checkoutRoot),
      undefined,
      undefined,
      originalCwd,
    );
    expect(prepared.settings.worktreeCwd).toBe(
      await fs.realpath(path.join(worktreePath, 'apps', 'desktop')),
    );
    expect(prepared.settings.path).toBe(await fs.realpath(worktreePath));
  });

  // 【補足】git リポジトリでない（findProjectRootForWorktree が undefined）場合でもフックで作成できること。
  // ここだけ createWorktreeForSession を本物の実装に戻し、フック経由の作成経路を通す。
  it('falls back to the requested project directory for non-Git hook creation', async () => {
    vi.mocked(findProjectRootForWorktree).mockResolvedValue(undefined);
    const actual = await vi.importActual<typeof import('./worktreeService.js')>(
      './worktreeService.js',
    );
    vi.mocked(createWorktreeForSession).mockImplementationOnce(
      actual.createWorktreeForSession,
    );
    const createHookAdapter = {
      hasWorktreeCreateHook: () => true,
      executeWorktreeCreateHook: async () => ({ worktreePath }),
    };

    const prepared = await worktreeSessionService.prepare(
      { sessionId: 'session-hook', createHookAdapter },
      {
        kind: 'create',
        name: 'feature',
        originalCwd: checkoutRoot,
        projectRoot: checkoutRoot,
      },
    );

    expect(prepared.created).toBe(true);
    expect(prepared.settings).toMatchObject({
      hookBased: true,
      worktreeCwd: await fs.realpath(worktreePath),
      originalCwd: checkoutRoot,
    });
  });

  it('rejects non-Git creation when no WorktreeCreate hook is configured', async () => {
    vi.mocked(findProjectRootForWorktree).mockResolvedValue(undefined);

    const preparation = worktreeSessionService.prepare(
      { sessionId: 'session-no-git' },
      {
        kind: 'create',
        name: 'feature',
        originalCwd: checkoutRoot,
        projectRoot: checkoutRoot,
      },
    );

    await expect(preparation).rejects.toBeInstanceOf(
      WorktreeRepositoryNotFoundError,
    );
    await expect(preparation).rejects.toBeInstanceOf(FatalConfigError);
  });

  it('rejects an original cwd outside the source checkout', async () => {
    await expect(
      worktreeSessionService.prepare(
        { sessionId: 'session-1' },
        {
          kind: 'create',
          name: 'feature',
          originalCwd: temporaryRoot,
          projectRoot: checkoutRoot,
        },
      ),
    ).rejects.toThrow(/outside the source checkout/);
  });

  // 【補足】worktree 内の apps をリポジトリ外へのシンボリックリンクに差し替え、対応先の
  // apps/desktop が worktree の外に解決されるケース。そこを作業ディレクトリにすると、エージェントが
  // worktree 外のファイルを編集してしまうため拒否する。
  it('rejects a corresponding path that resolves outside the worktree', async () => {
    const outsideDirectory = path.join(temporaryRoot, 'outside');
    await fs.mkdir(path.join(outsideDirectory, 'desktop'), { recursive: true });
    await fs.rm(path.join(worktreePath, 'apps'), {
      recursive: true,
      force: true,
    });
    await fs.symlink(outsideDirectory, path.join(worktreePath, 'apps'));

    await expect(
      worktreeSessionService.prepare(
        { sessionId: 'session-1' },
        {
          kind: 'create',
          name: 'feature',
          originalCwd: path.join(checkoutRoot, 'apps', 'desktop'),
          projectRoot: checkoutRoot,
        },
      ),
    ).rejects.toThrow(/resolves outside the worktree/);
  });

  it('rejects a missing corresponding project directory', async () => {
    await fs.rm(path.join(worktreePath, 'apps'), {
      recursive: true,
      force: true,
    });

    await expect(
      worktreeSessionService.prepare(
        { sessionId: 'session-1' },
        {
          kind: 'create',
          name: 'feature',
          originalCwd: path.join(checkoutRoot, 'apps', 'desktop'),
          projectRoot: checkoutRoot,
        },
      ),
    ).rejects.toThrow(/does not exist/);
  });

  // 【補足】created: true（このセッションが今作った）worktree で後続の検証が失敗した場合、
  // 作りっぱなしにせず cleanupCreatedWorktreeForSession で削除すること（補償処理 = compensation）。
  it('compensates a newly created worktree when its mapped project directory is missing', async () => {
    vi.mocked(createWorktreeForSession).mockResolvedValue({
      worktreePath,
      worktreeName: 'feature',
      originalHeadCommit: 'base-sha',
      created: true,
    });
    await fs.rm(path.join(worktreePath, 'apps'), {
      recursive: true,
      force: true,
    });

    await expect(
      worktreeSessionService.prepare(
        { sessionId: 'session-1' },
        {
          kind: 'create',
          name: 'feature',
          originalCwd: path.join(checkoutRoot, 'apps', 'desktop'),
          projectRoot: checkoutRoot,
        },
      ),
    ).rejects.toThrow(/does not exist/);

    expect(cleanupCreatedWorktreeForSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: await fs.realpath(worktreePath),
      }),
      await fs.realpath(checkoutRoot),
      undefined,
    );
  });

  it('preserves the source context and never claims creation when attaching', async () => {
    const activeWorktreeSettings = {
      name: 'current',
      path: path.join(temporaryRoot, 'current-worktree'),
      worktreeCwd: path.join(temporaryRoot, 'current-worktree'),
      baseSha: 'base-sha',
    };

    const prepared = await worktreeSessionService.prepare(
      { sessionId: 'session-attach', activeWorktreeSettings },
      {
        kind: 'attach',
        path: worktreePath,
        originalCwd: checkoutRoot,
        launchRoot: checkoutRoot,
      },
    );

    expect(resolveExistingWorktreeForSession).toHaveBeenCalledWith(
      'session-attach',
      worktreePath,
      checkoutRoot,
      activeWorktreeSettings,
      checkoutRoot,
    );
    expect(prepared.created).toBe(false);
    expect(prepared.settings).toMatchObject({
      originalCwd: checkoutRoot,
      worktreeCwd: await fs.realpath(worktreePath),
      enteredExisting: true,
    });
  });
});
