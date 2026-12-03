/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// packages/core/src/services/gitWorktreeService.ts（git worktree の作成・削除・
// 差分適用・未コミット変更の持ち越しなどを担うサービス）のユニットテスト。
// simple-git（git コマンドを Node から呼ぶライブラリ）と node:fs/promises を
// すべてモックし、「どの git コマンドがどの順で呼ばれるか」「失敗時にどう振る舞うか」
// を検証する。本物の git を使う検証は gitWorktreeService.symlinks.integ.test.ts 側。
// - 中断（AbortSignal）の扱い: git 開始前なら中断、開始後なら最後までやり切る
// - setupWorktrees / cleanupSession / applyWorktreeChanges（Arena 等の複数 worktree 機能）
// - 静的ヘルパー（parsePRReference, validateUserWorktreeSlug）と porcelain 出力の解析
// - applyStashSnapshot: 未コミット変更（dirty state）を別チェックアウトへ移す際の安全策

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  GitWorktreeService,
  WorktreeDirtyCarryConflictError,
  carryApplyErrorDetection,
} from './gitWorktreeService.js';
import type { WorktreeInfo } from './gitWorktreeService.js';
import { isCommandAvailable } from '../utils/shell-utils.js';

// 【補足】vi.hoisted() で作った値は、ファイル先頭へ巻き上げられる vi.mock() の
// ファクトリ内から参照できる（通常の const は vi.mock 実行時点でまだ未初期化）。
// `git` は simple-git インスタンスの偽物で、各メソッドを vi.fn() にしておき
// テストごとに戻り値を差し替える。
const hoistedMockSimpleGit = vi.hoisted(() => vi.fn());
const git = {
  env: vi.fn(),
  checkIsRepo: vi.fn(),
  init: vi.fn(),
  add: vi.fn(),
  commit: vi.fn(),
  revparse: vi.fn(),
  raw: vi.fn(),
  branch: vi.fn(),
  diff: vi.fn(),
  merge: vi.fn(),
  stash: vi.fn(),
};

vi.mock('simple-git', () => ({
  simpleGit: hoistedMockSimpleGit,
  CheckRepoActions: { IS_REPO_ROOT: 'is-repo-root' },
}));

vi.mock('../utils/shell-utils.js', () => ({
  isCommandAvailable: vi.fn(),
}));

const hoistedMockGetGlobalQwenDir = vi.hoisted(() => vi.fn());
vi.mock('../config/storage.js', () => ({
  Storage: {
    getGlobalQwenDir: hoistedMockGetGlobalQwenDir,
  },
}));

const hoistedMockFsMkdir = vi.hoisted(() => vi.fn());
const hoistedMockFsAccess = vi.hoisted(() => vi.fn());
const hoistedMockFsWriteFile = vi.hoisted(() => vi.fn());
const hoistedMockFsReaddir = vi.hoisted(() => vi.fn());
const hoistedMockFsStat = vi.hoisted(() => vi.fn());
const hoistedMockFsRm = vi.hoisted(() => vi.fn());
const hoistedMockFsReadFile = vi.hoisted(() => vi.fn());

// 【補足】node:fs/promises は本物を読み込んだ上で（importOriginal）、副作用のある
// 関数だけをモックに差し替える。これで実ファイルシステムに一切触れずに済む。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    mkdir: hoistedMockFsMkdir,
    access: hoistedMockFsAccess,
    writeFile: hoistedMockFsWriteFile,
    readdir: hoistedMockFsReaddir,
    stat: hoistedMockFsStat,
    rm: hoistedMockFsRm,
    readFile: hoistedMockFsReadFile,
  };
});

// 【補足】セッション s1・元リポジトリ /repo 固定で setupWorktrees を呼ぶ省略形。
const runSetup = (service: GitWorktreeService, worktreeNames: string[]) =>
  service.setupWorktrees({
    sessionId: 's1',
    sourceRepoPath: '/repo',
    worktreeNames,
  });

// 【補足】テスト用の WorktreeInfo を作る。`Partial<WorktreeInfo>` は全フィールドを
// 省略可能にした型で、`...over` で指定したフィールドだけ既定値を上書きする。
function worktreeInfo(
  name: string,
  over: Partial<WorktreeInfo> = {},
): WorktreeInfo {
  return {
    id: `s1/${name}`,
    name,
    path: `/mock-qwen/worktrees/s1/worktrees/${name}`,
    branch: `worktrees/s1/${name}`,
    isActive: true,
    createdAt: 1,
    ...over,
  };
}

/** `git.raw` calls whose argv starts with `prefix`. （引数配列が `prefix` で始まる `git.raw` 呼び出しの一覧） */
const rawCalls = (...prefix: string[]) =>
  git.raw.mock.calls.filter(
    (call) =>
      Array.isArray(call[0]) && prefix.every((arg, i) => call[0][i] === arg),
  );

// 【補足】指定した git サブコマンド（例: 'worktree','add'）が呼ばれた瞬間に
// `started` を resolve し、`release()` が呼ばれるまでその呼び出しを保留する。
// 「git 実行中に AbortSignal で中断したらどうなるか」というタイミング依存の
// 振る舞いを、決定的（毎回同じ順序）に再現するための仕掛け。
// 手順: 1) await started で git 開始を待つ 2) controller.abort() 3) 結果を確認
// 4) release() で保留を解く。
function holdGitCommand(...prefix: string[]) {
  let markStarted = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  git.raw.mockImplementation(async (args: string[]) => {
    if (prefix.every((arg, index) => args[index] === arg)) {
      markStarted();
      await held;
    }
    return '';
  });
  return { started, release };
}

describe('GitWorktreeService', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    hoistedMockGetGlobalQwenDir.mockReturnValue('/mock-qwen');
    (isCommandAvailable as Mock).mockReturnValue({ available: true });

    // 【補足】simpleGit() は毎回 git の浅いコピーを返す。メソッドは同じ vi.fn() を
    // 共有するので呼び出し記録は `git` 側で確認できる。`.env()` はメソッドチェーン
    // 用に同じインスタンスを返す。
    hoistedMockSimpleGit.mockImplementation(() => {
      const instance = { ...git };
      git.env.mockReturnValue(instance);
      return instance;
    });

    git.checkIsRepo.mockResolvedValue(true);
    git.init.mockResolvedValue(undefined);
    git.add.mockResolvedValue(undefined);
    git.commit.mockResolvedValue(undefined);
    git.revparse.mockResolvedValue('main\n');
    git.raw.mockResolvedValue('');
    git.branch.mockResolvedValue({ branches: {} });
    git.diff.mockResolvedValue('');
    git.merge.mockResolvedValue(undefined);
    git.stash.mockResolvedValue('');

    // 【補足】access は既定で ENOENT（ファイルが存在しない）を返し、
    // 「作成先パスはまだ空いている」状態をシミュレートする。
    hoistedMockFsMkdir.mockResolvedValue(undefined);
    hoistedMockFsAccess.mockRejectedValue({ code: 'ENOENT' });
    hoistedMockFsWriteFile.mockResolvedValue(undefined);
    hoistedMockFsReaddir.mockResolvedValue([]);
    hoistedMockFsStat.mockResolvedValue({ birthtimeMs: 123 });
    hoistedMockFsRm.mockResolvedValue(undefined);
    hoistedMockFsReadFile.mockResolvedValue('{}');
  });

  it('checkGitAvailable should return an error when git is unavailable', async () => {
    (isCommandAvailable as Mock).mockReturnValue({ available: false });
    const service = new GitWorktreeService('/repo');

    await expect(service.checkGitAvailable()).resolves.toEqual({
      available: false,
      error: 'Git is not installed. Please install Git.',
    });
  });

  // 【補足】isGitRepository は まず「リポジトリのルートか」を調べ、ダメなら
  // 引数なしの checkIsRepo()（サブディレクトリでも true）にフォールバックする。
  it('isGitRepository should fallback to checkIsRepo() when root check throws', async () => {
    git.checkIsRepo
      .mockRejectedValueOnce(new Error('root check failed'))
      .mockResolvedValueOnce(true);
    const service = new GitWorktreeService('/repo');

    await expect(service.isGitRepository()).resolves.toBe(true);
    expect(git.checkIsRepo).toHaveBeenNthCalledWith(1, 'is-repo-root');
    expect(git.checkIsRepo).toHaveBeenNthCalledWith(2);
  });

  it('isGitRepository should detect subdirectory inside an existing repo', async () => {
    // IS_REPO_ROOT returns false for a subdirectory, but checkIsRepo()
    // (without params) returns true because we're inside a repo.
    // サブディレクトリでは IS_REPO_ROOT は false を返すが、引数なしの
    // checkIsRepo() はリポジトリ内にいるので true を返す。
    git.checkIsRepo.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const service = new GitWorktreeService('/repo/subdir');

    await expect(service.isGitRepository()).resolves.toBe(true);
    expect(git.checkIsRepo).toHaveBeenNthCalledWith(1, 'is-repo-root');
    expect(git.checkIsRepo).toHaveBeenNthCalledWith(2);
  });

  // 【補足】ブランチ存在確認（for-each-ref）の最中に中断された場合、作成は
  // 中断理由（reason）で即座に reject し、その後 git が戻ってきても mkdir や
  // worktree add に進まないこと。Promise.race と setImmediate('pending') の組み合わせは
  // 「次のイベントループの周回までに決着したか」を判定する定番の書き方。
  it('cancels a pending branch check before preparing or creating the worktree', async () => {
    const { started, release } = holdGitCommand('for-each-ref');
    const service = new GitWorktreeService('/repo');
    const controller = new AbortController();
    const creation = service.createUserWorktree('feature', 'main', {
      signal: controller.signal,
    });

    try {
      await started;
      const reason = 'send-now';
      controller.abort(reason);
      await expect(
        Promise.race([creation, setImmediate('pending')]),
      ).rejects.toBe(reason);

      release();
      await setImmediate();
      expect(hoistedMockFsMkdir).not.toHaveBeenCalled();
      expect(rawCalls('worktree', 'add')).toHaveLength(0);
    } finally {
      release();
    }
  });

  // 【補足】逆に `git worktree add` が始まった後の中断は無視され、作成を最後まで
  // やり切る（中途半端な worktree が残るのを防ぐため）。中断直後は 'pending' のまま、
  // release 後に success: true で完了することを確認する。
  it('finishes worktree setup once Git has started the creation', async () => {
    hoistedMockFsReadFile.mockResolvedValue('/.qwen/worktrees/\n');
    const { started, release } = holdGitCommand('worktree', 'add');
    const service = new GitWorktreeService('/repo');
    const controller = new AbortController();
    const creation = service.createUserWorktree('feature', 'main', {
      signal: controller.signal,
    });

    try {
      await started;
      controller.abort('send-now');
      await expect(
        Promise.race([creation, setImmediate('pending')]),
      ).resolves.toBe('pending');
    } finally {
      release();
    }
    await expect(creation).resolves.toMatchObject({
      success: true,
      worktree: { branch: 'worktree-feature' },
    });
  });

  // 【補足】新規リポジトリでは init → HEAD を refs/heads/main に向ける →
  // 空でも作れる初期コミット、の順に実行されること（invocationCallOrder で順序を検証）。
  // ユーザーの git 既定ブランチ設定（master 等）に依存せず main に揃えるため。
  it('initializeRepository should initialize a new repo on main', async () => {
    git.checkIsRepo.mockResolvedValue(false);
    const service = new GitWorktreeService('/repo');

    const result = await service.initializeRepository();

    expect(result).toEqual({ initialized: true });
    expect(git.init).toHaveBeenCalledWith(false);
    expect(git.raw).toHaveBeenCalledWith([
      'symbolic-ref',
      'HEAD',
      'refs/heads/main',
    ]);
    expect(git.add).toHaveBeenCalledWith('.');
    expect(git.commit).toHaveBeenCalledWith('Initial commit', {
      '--allow-empty': null,
    });
    expect(git.init.mock.invocationCallOrder[0]!).toBeLessThan(
      git.raw.mock.invocationCallOrder[0]!,
    );
    expect(git.raw.mock.invocationCallOrder[0]!).toBeLessThan(
      git.commit.mock.invocationCallOrder[0]!,
    );
  });

  it('initializeRepository should not update HEAD for an existing repo', async () => {
    git.checkIsRepo.mockResolvedValue(true);
    const service = new GitWorktreeService('/repo');

    const result = await service.initializeRepository();

    expect(result).toEqual({ initialized: false });
    expect(git.init).not.toHaveBeenCalled();
    expect(git.raw).not.toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
  });

  // 【補足】'Model A' のような名前は 'model-a' に正規化（sanitize）され、
  // ブランチ名は「元ブランチ-セッションID-名前」、パスは
  // <グローバル .qwen>/worktrees/<セッション>/worktrees/<名前> になる。
  it('createWorktree should create a sanitized branch and worktree path', async () => {
    const service = new GitWorktreeService('/repo');

    const result = await service.createWorktree('s1', 'Model A');

    const expectedPath = path.join(
      '/mock-qwen',
      'worktrees',
      's1',
      'worktrees',
      'model-a',
    );
    expect(result.success).toBe(true);
    expect(result.worktree?.branch).toBe('main-s1-model-a');
    expect(result.worktree?.path).toBe(expectedPath);
    expect(git.raw).toHaveBeenCalledWith([
      'worktree',
      'add',
      '-b',
      'main-s1-model-a',
      expectedPath,
      'main',
    ]);
  });

  // 【補足】'Model A' と 'model_a' は正規化後に同じ名前になるので、git を
  // 呼ぶ前（isCommandAvailable すら呼ばない段階）でエラーにする。
  it('setupWorktrees should fail early for colliding sanitized names', async () => {
    const service = new GitWorktreeService('/repo');

    const result = await runSetup(service, ['Model A', 'model_a']);

    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.error).toContain('collides');
    expect(isCommandAvailable).not.toHaveBeenCalled();
  });

  it('setupWorktrees should return system error when git is unavailable', async () => {
    (isCommandAvailable as Mock).mockReturnValue({ available: false });
    const service = new GitWorktreeService('/repo');

    const result = await runSetup(service, ['model-a']);

    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      { name: 'system', error: 'Git is not installed. Please install Git.' },
    ]);
  });

  // 【補足】2 つ目の作成が失敗したら、1 つ目も含めてセッション全体を
  // cleanupSession で片付ける（中途半端な worktree を残さない）。
  // vi.spyOn は本物のメソッドを監視・差し替える（Mockito の spy に相当）。
  it('setupWorktrees should cleanup session after partial creation failure', async () => {
    const service = new GitWorktreeService('/repo');
    vi.spyOn(service, 'isGitRepository').mockResolvedValue(true);
    vi.spyOn(service, 'createWorktree')
      .mockResolvedValueOnce({
        success: true,
        worktree: worktreeInfo('a', { path: '/w/a' }),
      })
      .mockResolvedValueOnce({ success: false, error: 'boom' });
    const cleanupSpy = vi.spyOn(service, 'cleanupSession').mockResolvedValue({
      success: true,
      removedWorktrees: [],
      removedBranches: [],
      errors: [],
    });

    const result = await runSetup(service, ['a', 'b']);

    expect(result.success).toBe(false);
    expect(result.errors).toContainEqual({ name: 'b', error: 'boom' });
    expect(cleanupSpy).toHaveBeenCalledWith('s1');
  });

  it('listWorktrees should return empty array when session dir does not exist', async () => {
    const err = new Error('missing') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    hoistedMockFsReaddir.mockRejectedValue(err);
    const service = new GitWorktreeService('/repo');

    await expect(service.listWorktrees('missing')).resolves.toEqual([]);
  });

  // 【補足】`git worktree remove` が失敗しても、ディレクトリを直接削除して
  // `git worktree prune` で git 側の登録を掃除するフォールバックで成功扱いにする。
  it('removeWorktree should fallback to fs.rm + worktree prune when git remove fails', async () => {
    git.raw
      .mockRejectedValueOnce(new Error('remove failed'))
      .mockResolvedValueOnce('');
    const service = new GitWorktreeService('/repo');

    const result = await service.removeWorktree('/w/a');

    expect(result.success).toBe(true);
    expect(hoistedMockFsRm).toHaveBeenCalledWith('/w/a', {
      recursive: true,
      force: true,
    });
    expect(git.raw).toHaveBeenNthCalledWith(2, ['worktree', 'prune']);
  });

  // 【補足】既に中断済みの AbortSignal（AbortSignal.abort()）を渡すと、git も
  // fs.rm フォールバックも実行せずに中断理由で reject する。
  it('does not enter the removal fallback when cancelled before Git starts', async () => {
    const service = new GitWorktreeService('/repo');
    const reason = 'send-now';

    await expect(
      service.removeWorktree('/w/a', AbortSignal.abort(reason)),
    ).rejects.toBe(reason);
    expect(rawCalls('worktree', 'remove')).toHaveLength(0);
    expect(hoistedMockFsRm).not.toHaveBeenCalled();
  });

  // 【補足】removeUserWorktree が「この worktree が git に登録されたどのブランチか」
  // を確認している最中（getRegisteredWorktreeBranch を保留中）に中断した場合、
  // 削除処理には進まずに reject する。
  it('cancels while checkout registration is being verified', async () => {
    const service = new GitWorktreeService('/repo');
    let release = () => {};
    const checkout = new Promise<{ branch: string; headCommit: string }>(
      (resolve) => {
        release = () =>
          resolve({ branch: 'worktree-feature', headCommit: 'a' });
      },
    );
    const inspect = vi
      .spyOn(service, 'getRegisteredWorktreeBranch')
      .mockReturnValue(checkout);
    const controller = new AbortController();
    const removal = service.removeUserWorktree('feature', {
      signal: controller.signal,
    });

    try {
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      const reason = 'send-now';
      controller.abort(reason);
      await expect(
        Promise.race([removal, setImmediate('pending')]),
      ).rejects.toBe(reason);

      release();
      await setImmediate();
      expect(rawCalls('worktree', 'remove')).toHaveLength(0);
      expect(hoistedMockFsRm).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  // 【補足】`git worktree remove` 開始後の中断は無視し、ブランチ削除
  // （`git branch -d`）まで完了させる。途中でやめると「worktree は消えたのに
  // ブランチだけ残る」不整合が起きるため。
  it('finishes branch cleanup when cancelled after Git removal starts', async () => {
    const service = new GitWorktreeService('/repo');
    vi.spyOn(service, 'getRegisteredWorktreeBranch').mockResolvedValue({
      branch: 'worktree-feature',
      headCommit: 'a',
    });
    vi.spyOn(service, 'localBranchExists').mockResolvedValue(true);
    const { started, release } = holdGitCommand('worktree', 'remove');
    const controller = new AbortController();
    const removal = service.removeUserWorktree('feature', {
      deleteBranch: true,
      branchOwned: true,
      signal: controller.signal,
    });

    try {
      await started;
      controller.abort('send-now');
      await expect(
        Promise.race([removal, setImmediate('pending')]),
      ).resolves.toBe('pending');
    } finally {
      release();
    }
    await expect(removal).resolves.toMatchObject({
      success: true,
      deletedBranch: 'worktree-feature',
    });
    expect(git.branch).toHaveBeenCalledWith(['-d', 'worktree-feature']);
  });

  it('cleanupSession should remove branches from listed worktrees', async () => {
    const service = new GitWorktreeService('/repo');
    vi.spyOn(service, 'listWorktrees').mockResolvedValue(
      ['a', 'b'].map((name) =>
        worktreeInfo(name, {
          path: `/w/${name}`,
          branch: `main-s1-${name}`,
          createdAt: Date.now(),
        }),
      ),
    );
    vi.spyOn(service, 'removeWorktree').mockResolvedValue({ success: true });

    const result = await service.cleanupSession('s1');

    expect(result.success).toBe(true);
    expect(result.removedBranches).toEqual(['main-s1-a', 'main-s1-b']);
    expect(git.branch).toHaveBeenCalledWith(['-D', 'main-s1-a']);
    expect(git.branch).toHaveBeenCalledWith(['-D', 'main-s1-b']);
    expect(git.raw).toHaveBeenCalledWith(['worktree', 'prune']);
  });

  // 【補足】worktree の差分は「全変更を add してから diff --cached」で取る
  // （未追跡ファイルも含めるため）。コミットは作らない。--no-ext-diff /
  // --no-textconv はユーザー設定の外部 diff ツールに出力を変えられないため、
  // --binary はバイナリファイルも patch に含めるため。
  it('getWorktreeDiff should return staged raw diff without creating commits', async () => {
    const service = new GitWorktreeService('/repo');
    git.diff.mockResolvedValue('diff --git a/a.ts b/a.ts');

    const diff = await service.getWorktreeDiff('/w/a', 'main');

    expect(diff).toBe('diff --git a/a.ts b/a.ts');
    expect(git.add).toHaveBeenCalledWith(['--all']);
    expect(git.diff).toHaveBeenCalledWith([
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--cached',
      'main',
    ]);
    expect(git.commit).not.toHaveBeenCalled();
  });

  // 【補足】worktree の変更を元リポジトリへ反映する流れ:
  // 1) worktree 作成時に記録した基準コミット（baseline）を git log --grep で探す
  // 2) 基準コミットとの差分を patch として一時ファイル（.worktree-apply-*）に書く
  // 3) 元リポジトリで git apply し、最後に一時ファイルを削除する
  // mockResolvedValueOnce を連ねると、呼ばれた順に 1 回ずつ値を返す。
  it('applyWorktreeChanges should apply raw patch via git apply', async () => {
    const service = new GitWorktreeService('/repo');
    git.raw
      .mockResolvedValueOnce('baseline-sha\n') // resolveBaseline log --grep （基準コミットの検索）
      .mockResolvedValueOnce('') // reset (from withStagedChanges) （withStagedChanges 後の reset）
      .mockResolvedValueOnce(''); // git apply （patch の適用）
    git.diff.mockResolvedValueOnce('diff --git a/a.ts b/a.ts');

    const result = await service.applyWorktreeChanges('/w/a', '/repo');

    expect(result.success).toBe(true);
    expect(git.add).toHaveBeenCalledWith(['--all']);
    // Should diff against the baseline commit, not merge-base
    // merge-base ではなく基準コミットに対して diff を取るべき。
    expect(git.diff).toHaveBeenCalledWith([
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--cached',
      'baseline-sha',
    ]);

    const applyCall = rawCalls('apply')[0];
    expect(applyCall).toBeDefined();
    // When baseline is used, --3way is omitted (target working tree
    // matches the pre-image, so plain apply works cleanly).
    // 基準コミットを使う場合は --3way を付けない（適用先の作業ツリーが patch の
    // 適用前の状態（pre-image）と一致するので、通常の apply で問題なく適用できる）。
    expect(applyCall?.[0]?.slice(0, 2)).toEqual([
      'apply',
      '--whitespace=nowarn',
    ]);
    expect(hoistedMockFsWriteFile).toHaveBeenCalled();
    expect(hoistedMockFsRm).toHaveBeenCalledWith(
      expect.stringContaining('.worktree-apply-'),
      { force: true },
    );
  });

  it('applyWorktreeChanges should skip apply when patch is empty', async () => {
    const service = new GitWorktreeService('/repo');
    git.raw.mockResolvedValueOnce('baseline-sha\n'); // resolveBaseline （基準コミットの検索）
    // 【補足】空白だけの diff = 変更なし。apply も一時ファイル書き込みもしない。
    git.diff.mockResolvedValueOnce('   \n');

    const result = await service.applyWorktreeChanges('/w/a', '/repo');

    expect(result.success).toBe(true);
    expect(rawCalls('apply')[0]).toBeUndefined();
    expect(hoistedMockFsWriteFile).not.toHaveBeenCalled();
  });

  it('applyWorktreeChanges should return error when git apply fails', async () => {
    const service = new GitWorktreeService('/repo');
    git.raw
      .mockResolvedValueOnce('baseline-sha\n') // resolveBaseline （基準コミットの検索）
      .mockResolvedValueOnce('') // reset from withStagedChanges （withStagedChanges 後の reset）
      .mockRejectedValueOnce(new Error('apply failed'));
    // 【補足】apply 失敗時もエラーを返しつつ、一時 patch ファイルは必ず削除される
    // （finally での後始末）ことを確認する。
    git.diff.mockResolvedValueOnce('diff --git a/a.ts b/a.ts');

    const result = await service.applyWorktreeChanges('/w/a', '/repo');

    expect(result.success).toBe(false);
    expect(result.error).toContain('apply failed');
    expect(hoistedMockFsRm).toHaveBeenCalledWith(
      expect.stringContaining('.worktree-apply-'),
      { force: true },
    );
  });

  // 【補足】dirty state（元リポジトリの未コミット変更）を新しい各 worktree へ
  // 持ち越す処理の検証。`git stash create` で作業ツリーを stash コミット化
  // （stash リストには積まない）し、各 worktree で `git stash apply <sha>` する。
  describe('dirty state propagation', () => {
    /** setupWorktrees over `names`, each of whose creation succeeds. （`names` 全部の作成が成功する前提で setupWorktrees を実行する） */
    function setupCreated(...names: string[]) {
      const service = new GitWorktreeService('/repo');
      vi.spyOn(service, 'isGitRepository').mockResolvedValue(true);
      const create = vi.spyOn(service, 'createWorktree');
      const created = (name: string) => ({
        success: true,
        worktree: worktreeInfo(name),
      });
      if (names.length === 1) create.mockResolvedValue(created(names[0]!));
      else
        for (const name of names) create.mockResolvedValueOnce(created(name));
      return runSetup(service, names);
    }

    it('setupWorktrees should apply dirty state snapshot to each worktree', async () => {
      git.stash.mockResolvedValue('snapshot-sha\n');

      const result = await setupCreated('a', 'b');

      expect(result.success).toBe(true);
      expect(git.stash).toHaveBeenCalledWith(['create']);
      // stash apply should be called once per worktree
      // stash apply は worktree ごとに 1 回呼ばれるはず
      const stashApplyCalls = rawCalls('stash', 'apply');
      expect(stashApplyCalls).toHaveLength(2);
      expect(stashApplyCalls[0]![0]).toEqual([
        'stash',
        'apply',
        'snapshot-sha',
      ]);
    });

    // 【補足】変更が無いと `git stash create` は空文字を返すので apply しない。
    it('setupWorktrees should skip stash apply when working tree is clean', async () => {
      git.stash.mockResolvedValue('\n');

      const result = await setupCreated('a');

      expect(result.success).toBe(true);
      expect(rawCalls('stash', 'apply')).toHaveLength(0);
    });

    it('setupWorktrees should still succeed when stash apply fails', async () => {
      git.stash.mockResolvedValue('snapshot-sha\n');
      // Only the apply fails; the reset/clean restore succeeds, so the
      // worktree is back at committed state and the fail-open baseline is
      // safe. (A restore that ALSO fails is refused — see the R8-3 case.)
      // 失敗するのは apply だけで、reset/clean による復元は成功する。よって worktree は
      // コミット済みの状態に戻っており、失敗を許容して基準コミットを作っても安全。
      // （復元「も」失敗した場合は拒否される — R8-3 のケースを参照）
      git.raw.mockImplementation(async (args: string[]) => {
        if (args[0] === 'stash' && args[1] === 'apply') {
          throw new Error('stash apply conflict');
        }
        return '';
      });

      const result = await setupCreated('a');

      // Setup should still succeed — dirty state failure is non-fatal
      // セットアップ自体は成功するべき — dirty state の持ち越し失敗は致命的ではない
      expect(result.success).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    // 【補足】R8-3 などはレビュー指摘の番号（Round 8 の 3 番目）と思われる。【推測】
    it('setupWorktrees refuses to baseline when the carry restore itself fails (R8-3)', async () => {
      git.stash.mockResolvedValue('snapshot-sha\n');
      // Every raw call rejects, so the reset/clean restore fails too: the
      // worktree may hold a half-applied overlay and must not be baselined.
      // すべての raw 呼び出しが失敗するので reset/clean による復元も失敗する。
      // worktree には中途半端に適用された変更が残っている可能性があり、その状態を
      // 基準コミットにしてはならない（後の差分計算が狂うため）。
      git.raw.mockRejectedValue(new Error('stash apply conflict'));

      await expect(setupCreated('a')).rejects.toThrow(
        /restore to committed state also failed/,
      );
    });

    it('setupWorktrees reaps created worktrees when the carry restore fails (R11-4)', async () => {
      const service = new GitWorktreeService('/repo');
      vi.spyOn(service, 'isGitRepository').mockResolvedValue(true);
      vi.spyOn(service, 'createWorktree').mockResolvedValue({
        success: true,
        worktree: worktreeInfo('a'),
      });
      const cleanup = vi.spyOn(service, 'cleanupSession').mockResolvedValue({
        success: true,
        removedWorktrees: [],
        removedBranches: [],
        errors: [],
      });
      git.stash.mockResolvedValue('snapshot-sha\n');
      git.raw.mockRejectedValue(new Error('stash apply conflict'));

      await expect(
        service.setupWorktrees({
          sessionId: 's1',
          sourceRepoPath: '/repo',
          worktreeNames: ['a'],
        }),
      ).rejects.toThrow(/restore to committed state also failed/);
      // The abort must reap the worktrees already created, not orphan them.
      // 中止時は作成済みの worktree を回収しなければならない（孤児にしない）。
      expect(cleanup).toHaveBeenCalledWith('s1');
    });

    it('setupWorktrees should still succeed when stash create fails', async () => {
      git.stash.mockRejectedValue(new Error('stash create failed'));

      const result = await setupCreated('a');

      // Setup should still succeed — stash create failure is non-fatal
      // セットアップ自体は成功するべき — stash create の失敗は致命的ではない
      expect(result.success).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  // 【補足】parsePRReference はユーザー入力（`#123` や PR の URL）から PR 番号を
  // 取り出す静的メソッド。認識できなければ null を返し、呼び出し側は通常の
  // worktree 名（slug）として扱う。
  describe('parsePRReference', () => {
    const parse = (input: string) => GitWorktreeService.parsePRReference(input);

    it('recognises #N shorthand', () => {
      expect(parse('#123')).toBe(123);
      expect(parse('#1')).toBe(1);
      expect(parse('#99999')).toBe(99999);
    });

    it('trims surrounding whitespace before matching', () => {
      expect(parse('  #42  ')).toBe(42);
    });

    it('rejects leading zeros to keep round-trips unambiguous', () => {
      expect(parse('#0123')).toBeNull();
      expect(parse('#0')).toBeNull();
    });

    it('recognises full GitHub PR URLs (any host)', () => {
      expect(parse('https://github.com/QwenLM/qwen-code/pull/4174')).toBe(4174);
      expect(parse('http://gh.enterprise.example.com/team/repo/pull/9')).toBe(
        9,
      );
    });

    it('tolerates trailing slash, query string, and fragment', () => {
      expect(parse('https://github.com/o/r/pull/123/')).toBe(123);
      expect(parse('https://github.com/o/r/pull/123?foo=bar')).toBe(123);
      expect(parse('https://github.com/o/r/pull/123#discussion_r999')).toBe(
        123,
      );
    });

    it('returns null for plain slugs and malformed inputs', () => {
      expect(parse('my-feature')).toBeNull();
      expect(parse('#abc')).toBeNull();
      expect(parse('123')).toBeNull();
      expect(parse('https://example.com/')).toBeNull();
      expect(parse('https://github.com/o/r/issues/123')).toBeNull();
      expect(parse('')).toBeNull();
    });

    // 【補足】`as unknown as string` は型チェックを黙らせて不正な値を渡すための
    // 二重キャスト。JS から呼ばれた場合などに例外を投げないことを確認する。
    it('safely handles non-string input', () => {
      expect(parse(undefined as unknown as string)).toBeNull();
      expect(parse(null as unknown as string)).toBeNull();
    });
  });

  // 【補足】getMainWorktreePath は `git worktree list --porcelain`（機械可読な出力）
  // の先頭エントリをメイン worktree として返す。さらに `git rev-parse
  // --git-common-dir` を候補パスと cwd の両方で実行し、同じ共通 .git ディレクトリに
  // 解決されるか往復検証（round-trip）してから採用する。改行入りのパス等で解析が
  // ずれ、別リポジトリを指してしまう事故を防ぐため。
  describe('getMainWorktreePath', () => {
    /** One porcelain `worktree` record. （porcelain 出力の `worktree` レコード 1 件分） */
    const entry = (dir: string, branch = 'main') =>
      `worktree ${dir}\nHEAD abc123\nbranch refs/heads/${branch}\n`;

    /** Queues `git.raw` answers (an Error rejects), then resolves from `cwd`. （`git.raw` の応答を順に積み（Error なら reject）、`cwd` から解決する） */
    function mainPath(cwd: string, answers: Array<string | Error>) {
      for (const answer of answers) {
        if (answer instanceof Error) git.raw.mockRejectedValueOnce(answer);
        else git.raw.mockResolvedValueOnce(answer);
      }
      return new GitWorktreeService(cwd).getMainWorktreePath();
    }

    it('parses the first porcelain entry as the main worktree path', async () => {
      const porcelain =
        entry('/repo') + '\n' + entry('/repo/.qwen/worktrees/wt', 'wt');
      // Round-trip validation: `--git-common-dir` answers absolute from a
      // linked worktree and relative from the main tree; both resolve to the
      // same common dir.
      // 往復検証: `--git-common-dir` はリンクされた worktree からは絶対パスで、
      // メインツリーからは相対パスで答えるが、どちらも同じ共通ディレクトリに解決される。
      await expect(
        mainPath('/repo/.qwen/worktrees/wt', [porcelain, '/repo/.git', '.git']),
      ).resolves.toBe('/repo');
      expect(git.raw).toHaveBeenCalledWith(['worktree', 'list', '--porcelain']);
    });

    // 【補足】it.each は表駆動テスト（JUnit の @ParameterizedTest に相当）。
    // 各行は [テスト名, cwd, git.raw の応答列, 期待値] のタプル。
    it.each<[string, string, Array<string | Error>, string | null]>([
      [
        'accepts a bare-repository first entry',
        '/srv/repo.git',
        ['worktree /srv/repo.git\nbare\n', '.', '.'],
        '/srv/repo.git',
      ],
      [
        'returns null when the first line is not a worktree entry',
        '/repo',
        ['HEAD abc123\n'],
        null,
      ],
      ['returns null when the porcelain output is empty', '/repo', [''], null],
      [
        'returns null when git fails',
        '/repo',
        [new Error('git unavailable')],
        null,
      ],
      // A main-tree path containing a newline splits the first porcelain
      // entry across lines; the truncated prefix can resolve inside a
      // DIFFERENT repository and aim the containment gate at that repo's
      // worktree registry. The path remainder lands where a record attribute
      // belongs; it is not one, so the anchor is refused and callers fall
      // back to `--show-toplevel`, which keeps interior newlines intact.
      // メインツリーのパスに改行が含まれると、porcelain の先頭エントリが複数行に
      // 分断される。切り詰められた先頭部分が「別の」リポジトリ内に解決されると、
      // 封じ込め（containment）判定がそのリポジトリの worktree 登録簿を見てしまう。
      // 残りのパス片はレコード属性の位置に来るが属性ではないので、アンカー（基点）は
      // 拒否され、呼び出し側は内部の改行を保持する `--show-toplevel` にフォールバックする。
      [
        'returns null when the main-tree path contains a newline',
        '/outer/sub/\nR1',
        [entry('/outer/sub/\nR1')],
        null,
      ],
      // The attribute-shape backstop: a remainder that is itself a record
      // attribute (`detached`, `HEAD …`, …), or a path ending right at a
      // newline, parses cleanly, so the parse check alone cannot catch the
      // truncation. The round-trip refuses the anchor: probed at the
      // truncated prefix, `--git-common-dir` resolves against a DIFFERENT
      // repository (git -C /outer/sub walks up into the enclosing one).
      // 属性の形による最後の防衛線: 残りのパス片がそれ自体レコード属性
      // （`detached`、`HEAD …` 等）だったり、パスがちょうど改行で終わったりすると
      // 解析は正常に通ってしまい、解析チェックだけでは切り詰めを検出できない。
      // そこで往復検証がアンカーを拒否する: 切り詰めた先頭部分で調べると
      // `--git-common-dir` は「別の」リポジトリに解決される
      // （git -C /outer/sub は上位ディレクトリを辿って外側のリポジトリに入る）。
      [
        'returns null when the truncated prefix belongs to another repository',
        '/outer/sub/\ndetached',
        [entry('/outer/sub/\ndetached'), '.git', '/outer/.git'],
        null,
      ],
      [
        'returns null when the anchor probe fails',
        '/gone/repo',
        [entry('/gone/repo'), '.git', new Error('not a git repository')],
        null,
      ],
      // git preserves a path's leading/trailing whitespace verbatim in the
      // porcelain output; the parse must not mutate the anchor (a trim would
      // aim every subsequent gate at a different directory).
      // git は porcelain 出力でパスの先頭・末尾の空白をそのまま保持する。解析で
      // アンカーを変えてはならない（trim すると以降の判定がすべて別ディレクトリを向く）。
      [
        'preserves whitespace in the main worktree path',
        '/srv/proj ',
        [entry('/srv/proj '), '.git', '.git'],
        '/srv/proj ',
      ],
      // git's stdout is LF-terminated on all platforms, so a trailing CR in
      // the porcelain answer is part of the directory name, not a terminator.
      // git の標準出力はどのプラットフォームでも LF 区切りなので、porcelain 応答の
      // 末尾の CR（\r）は行末記号ではなくディレクトリ名の一部である。
      [
        'preserves a trailing CR in the main worktree path',
        '/srv/proj\r',
        [entry('/srv/proj\r'), '.git', '.git'],
        '/srv/proj\r',
      ],
    ])('%s', async (_title, cwd, answers, expected) => {
      await expect(mainPath(cwd, answers)).resolves.toBe(expected);
    });
  });

  describe('getRepoTopLevel', () => {
    it('preserves whitespace in the repository top-level path', async () => {
      git.raw.mockResolvedValueOnce('/srv/proj \n');
      const service = new GitWorktreeService('/srv/proj ');

      await expect(service.getRepoTopLevel()).resolves.toBe('/srv/proj ');
    });

    // git's stdout is LF-terminated on all platforms, so a trailing CR in
    // the answer is part of the directory name, not a line terminator.
    // git の標準出力はどのプラットフォームでも LF 区切りなので、応答末尾の CR は
    // 行末記号ではなくディレクトリ名の一部である（末尾の \n だけを取り除く）。
    it('preserves a trailing CR in the repository top-level path', async () => {
      git.raw.mockResolvedValueOnce('/srv/proj\r\n');
      const service = new GitWorktreeService('/srv/proj\r');

      await expect(service.getRepoTopLevel()).resolves.toBe('/srv/proj\r');
    });
  });

  // 【補足】validateUserWorktreeSlug はユーザー指定の worktree 名を検証し、
  // 問題なければ null、だめならエラーメッセージを返す。`Parameters<typeof f>` は
  // 関数 f の引数型をタプルとして取り出す TypeScript の組み込み型。
  describe('validateUserWorktreeSlug', () => {
    const validate = (
      ...args: Parameters<typeof GitWorktreeService.validateUserWorktreeSlug>
    ) => GitWorktreeService.validateUserWorktreeSlug(...args);

    it('reserves pr-<number> slugs for PR-backed worktrees', () => {
      expect(validate('pr-42')).toMatch(/reserved/);
      // `pr-0` is not the reserved shape and stays a legal user slug; the
      // backfill's [1-9] pattern simply never binds it.
      // `pr-0` は予約された形ではないので、ユーザーの slug として正当なまま。
      // 後から PR と結び付ける処理（backfill）の [1-9] パターンには決して一致しない。
      expect(validate('pr-0')).toBeNull();
      expect(validate('my-pr-42')).toBeNull();
    });

    it('allows the pr-<number> shape for PR-backed creators only', () => {
      expect(validate('pr-42', { allowPrBackedShape: true })).toBeNull();
      // The other slug rules still apply.
      // それ以外の slug ルール（使える文字の制限など）は引き続き適用される。
      expect(validate('pr-42/..', { allowPrBackedShape: true })).toMatch(
        /may only contain/,
      );
    });
  });
});

// 【補足】carryApplyErrorDetection は simple-git の `errors` オプションに渡す
// 独自のエラー判定関数。(既に検出されたエラー, 実行結果) を受け取り、エラーなら
// Error を、成功なら undefined を返す。applyStashSnapshot で使われる。
describe('carryApplyErrorDetection', () => {
  // 【補足】simple-git が渡す実行結果（終了コードと stdout/stderr の Buffer 配列）の偽物。
  const result = (
    exitCode: number,
    stdOut: string[] = [],
    stdErr: string[] = [],
  ) => ({
    exitCode,
    stdOut: stdOut.map((s) => Buffer.from(s)),
    stdErr: stdErr.map((s) => Buffer.from(s)),
  });

  it('treats a non-zero exit with empty stderr as an error (the CI git shape)', () => {
    // simple-git's default detection is `exitCode && stdErr.length`; a git
    // apply that fails with empty stderr must still surface, or the carry
    // is recorded as landed when it never did.
    // simple-git の既定の判定は `exitCode && stdErr.length`（終了コード非 0 かつ
    // stderr あり）。stderr が空のまま失敗する git apply もエラーとして表に出さないと、
    // 実際には適用されていない持ち越しが「適用済み」と記録されてしまう。
    const err = carryApplyErrorDetection(undefined, result(1));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('exited with code 1');
  });

  it('surfaces the git message from either stream', () => {
    expect(
      carryApplyErrorDetection(
        undefined,
        result(1, [], ['could not write index']),
      ),
    ).toMatchObject({ message: 'could not write index' });
    expect(
      carryApplyErrorDetection(undefined, result(1, ['stdout message'], [])),
    ).toMatchObject({ message: 'stdout message' });
  });

  it('passes a clean exit through', () => {
    expect(carryApplyErrorDetection(undefined, result(0))).toBeUndefined();
  });

  it('preserves an error simple-git already detected', () => {
    const prior = new Error('prior');
    expect(carryApplyErrorDetection(prior, result(0))).toBe(prior);
    expect(carryApplyErrorDetection(prior, result(1))).toBe(prior);
  });
});

// 【補足】applyStashSnapshot(checkoutPath, snapshot) は stash スナップショット
// （未コミット変更）を別のチェックアウトへ適用する。セッションを別 worktree へ
// 移す（handoff）際に使われ、ユーザーの作業を失わないことが最優先。そのため
// 「確認できないなら失敗扱い（fail closed）」が基本方針で、失敗時は
// WorktreeDirtyCarryConflictError（conflict / restoreFailed フラグ付き）を投げる。
// 流れ: 1) スナップショットが触るパスを git diff で取得 2) 適用先の ignored な
// 未追跡ファイルと重ならないか確認 3) git stash apply 4) ls-files -u で未マージ
// エントリが無いか確認 5) 衝突なら reset --hard HEAD で元に戻す。
describe('applyStashSnapshot index-state verification', () => {
  it('fails closed when the index cannot be read after a clean apply (R9)', async () => {
    // The apply itself succeeds (exit 0), but ls-files -u fails, so the
    // index state cannot be confirmed clean. The handoff must not move the
    // session without that confirmation.
    // apply 自体は成功（終了コード 0）するが ls-files -u が失敗するので、
    // index（ステージング領域）がクリーンだと確認できない。その確認なしに
    // handoff がセッションを移動してはならない。
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'ls-files') throw new Error('index unreadable');
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toBeInstanceOf(WorktreeDirtyCarryConflictError);
  });

  // 【補足】stash apply 自体が環境要因（index に書けない等）で失敗した場合は
  // conflict: false とし、内容の衝突とは区別して呼び出し側に伝える。
  it('marks an environment failure as non-conflict (R9)', async () => {
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'stash') throw new Error('could not write index');
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({ conflict: false });
  });

  it('resolves on a clean apply with a readable empty index', async () => {
    git.raw.mockResolvedValue('');
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).resolves.toBeUndefined();
  });

  // 【補足】ls-files -u が「ステージ番号 1」の行を返す = 未マージ（衝突）エントリあり。
  // その場合は reset --hard HEAD で衝突マーカーを消し、restoreFailed: false で報告する。
  it('restores committed state after a conflicting apply', async () => {
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'ls-files') return '100644 sha 1\tf.txt\n';
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({ conflict: true, restoreFailed: false });
    expect(git.raw).toHaveBeenCalledWith(['reset', '--hard', 'HEAD']);
  });

  it('reports a failed restore after a conflicting apply (R8-3 sibling)', async () => {
    // The apply conflicts (unmerged entries) AND the reset --hard restore
    // fails (locked index): the error must not claim the checkout was
    // restored — the caller's rollback must know markers may survive.
    // apply が衝突（未マージエントリあり）し、さらに reset --hard による復元も
    // 失敗する（index がロックされている）。エラーは「チェックアウトを復元した」と
    // 主張してはならない — 呼び出し側のロールバックは衝突マーカーが残っている
    // かもしれないと知る必要がある。
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'ls-files') return '100644 sha 1\tf.txt\n';
      if (args[0] === 'reset') throw new Error('index locked');
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({
      conflict: true,
      restoreFailed: true,
      message: expect.stringContaining(
        'restore to committed state also failed',
      ),
    });
  });

  // 【補足】以下 3 つは「apply の前」の安全確認の検証。`git stash apply` は
  // ignored な未追跡ファイル（例: .gitignore 対象の secret.env）を黙って上書きし、
  // その内容は git のどこにも保存されていないので失われる。そこで事前に
  // 「スナップショットが触るパス」と「適用先の ignored ファイル」の重なりを調べる。
  // どちらかが調べられなければ conflict: true で失敗させ、stash apply を実行しない。
  it('fails closed when the snapshot paths cannot be determined (R12-2)', async () => {
    git.raw.mockClear();
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'diff') throw new Error('bad snapshot');
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({ conflict: true });
    expect(git.raw).not.toHaveBeenCalledWith(['stash', 'apply', 'snap']);
  });

  // 【補足】ignored ファイルはリポジトリのルートから列挙する必要がある
  // （checkoutPath がサブディレクトリだと範囲と基点がずれるため）。そのルートを
  // rev-parse で得られなければ失敗させる。
  it('fails closed when the target repository root cannot be determined (R15-1)', async () => {
    git.raw.mockClear();
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'diff') return 'secret.env\0';
      if (args[0] === 'rev-parse') throw new Error('not a repository');
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({ conflict: true });
    expect(git.raw).not.toHaveBeenCalledWith(['stash', 'apply', 'snap']);
  });

  it('fails closed when the ignored set cannot be determined (R12-2)', async () => {
    git.raw.mockClear();
    git.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'diff') return 'secret.env\0';
      if (args[0] === 'rev-parse') return '/repo\n';
      if (args[0] === 'ls-files' && args[1] === '--others') {
        throw new Error('index unreadable');
      }
      return '';
    });
    const service = new GitWorktreeService('/repo');
    await expect(
      service.applyStashSnapshot('/repo', 'snap'),
    ).rejects.toMatchObject({ conflict: true });
    expect(git.raw).not.toHaveBeenCalledWith(['stash', 'apply', 'snap']);
  });
});
