/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-git-state.ts の WorkspaceGitState（ワークスペースごとに
// Git のブランチ名・作業ツリー状態をキャッシュし、変化を SSE イベント git_branch_changed /
// git_status_changed として配信するクラス）の単体テスト。
// - core 側の Git 呼び出し（getGitWorkingTreeStatus / resolveBranchName / watchRepoBranch）は
//   すべてモックし、git を実行せずに状態遷移・キャッシュ・間引き（throttle）・破棄後の挙動を検証する。
// - 設計の要点は stale-while-revalidate: 通常の getStatus は最後に分かっている状態を即返し、
//   裏で再計算する。`{ wait: true }` を付けると新しい計算結果を待って返す。
// - 本体の呼び出し元: packages/cli/src/serve/server.ts（生成・破棄）、
//   serve/routes/workspace-git.ts（GET /workspace/git）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getGitWorkingTreeStatus,
  resolveBranchName,
  watchRepoBranch,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core';
import type { WorkspaceEventPublisher } from './acp-session-bridge.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { WorkspaceGitState } from './workspace-git-state.js';

vi.mock('@qwen-code/qwen-code-core', () => ({
  getGitWorkingTreeStatus: vi.fn(),
  resolveBranchName: vi.fn(),
  watchRepoBranch: vi.fn(),
}));

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

// 【補足】vi.mocked() はモック済み関数に Mock 型を付けるだけの型ヘルパー（実行時は同じ関数）。
const getGitWorkingTreeStatusMock = vi.mocked(getGitWorkingTreeStatus);
const resolveBranchNameMock = vi.mocked(resolveBranchName);
const watchRepoBranchMock = vi.mocked(watchRepoBranch);
const writeStderrLineSafeMock = vi.mocked(writeStderrLineSafe);

// 【補足】作業ツリー状態のテストデータを作る。既定値（main・変更なし）を overrides で上書きする。
function summary(
  overrides: Partial<GitWorkingTreeStatus> = {},
): GitWorkingTreeStatus {
  return {
    branch: 'main',
    detached: false,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    stashCount: 0,
    ...overrides,
    hasHead: overrides.hasHead ?? true,
  };
}

// 【補足】イベント配信先（ブリッジ）のスタブと、その配信関数のモックを組で返す。
function bridgeWith(publishWorkspaceEvent = vi.fn()) {
  return {
    bridge: { publishWorkspaceEvent } satisfies WorkspaceEventPublisher,
    publishWorkspaceEvent,
  };
}

describe('WorkspaceGitState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no working-tree summary, so getStatus returns the branch-only
    // v2 shape. Tests that exercise enriched fields override this.
    // 既定では作業ツリーの要約を返さない（null）ので、getStatus はブランチだけの v2 形式を返す。
    // 詳細フィールドを試すテストはこれを上書きする。
    getGitWorkingTreeStatusMock.mockResolvedValue(null);
  });

  // 【補足】ブランチ監視（watchRepoBranch）のコールバックが発火しても、ブランチ名が実際に変わった
  // ときだけ git_branch_changed を配信する。dispose() で監視が解除されることも確認する。
  it('returns the current branch and publishes only real changes', async () => {
    let onChange: (() => void) | undefined;
    const dispose = vi.fn();
    const publishWorkspaceEvent = vi.fn();
    resolveBranchNameMock
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('feature/web-shell');
    watchRepoBranchMock.mockImplementation(async (_cwd, callback) => {
      onChange = callback;
      return dispose;
    });
    const state = new WorkspaceGitState();

    await expect(
      state.getStatus('/workspace', {
        publishWorkspaceEvent,
      } satisfies WorkspaceEventPublisher),
    ).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });

    onChange?.();
    await vi.waitFor(() =>
      expect(resolveBranchNameMock).toHaveBeenCalledTimes(2),
    );
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();

    onChange?.();
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'git_branch_changed',
        data: { workspaceCwd: '/workspace', branch: 'feature/web-shell' },
      }),
    );

    state.dispose();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  // 【補足】作業ツリー状態の取得が例外を投げても、500 エラーにせずブランチだけの形式で返す。
  it('degrades to the branch-only shape when the working-tree summary throws', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    // Not a graceful `null` — an actual rejection (e.g. an unexpected
    // child_process failure). The `.catch(() => null)` in getStatus must
    // convert it into the branch-only v2 response instead of a thrown error
    // that would 500 every `GET /workspace/git`.
    //
    // 日本語
    // 穏当な `null` ではなく本物の reject（例: 想定外の child_process の失敗）。getStatus 内の
    // `.catch(() => null)` がそれをブランチだけの v2 応答に変換しなければならない。さもないと例外となり、
    // すべての `GET /workspace/git` が 500 になってしまう。
    getGitWorkingTreeStatusMock.mockRejectedValueOnce(
      new Error('git exploded'),
    );
    const state = new WorkspaceGitState();

    await expect(
      state.getStatus(
        '/workspace',
        {
          publishWorkspaceEvent: vi.fn(),
        } satisfies WorkspaceEventPublisher,
        { wait: true },
      ),
    ).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });
  });

  // 【補足】Git リポジトリでないワークスペースは branch: null。同時に 2 回呼んでも
  // ブランチ解決と監視の開始は 1 回だけ（エントリを共有）。
  it('returns null and keeps the watcher shared for a non-git workspace', async () => {
    resolveBranchNameMock.mockResolvedValue(undefined);
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const [first, second] = await Promise.all([
      state.getStatus('/plain', bridge),
      state.getStatus('/plain', bridge),
    ]);

    expect(first.branch).toBeNull();
    expect(second.branch).toBeNull();
    expect(resolveBranchNameMock).toHaveBeenCalledOnce();
    expect(watchRepoBranchMock).toHaveBeenCalledOnce();
  });

  // 【補足】初回のエントリ作成が失敗しても失敗をキャッシュせず、次の呼び出しで作り直す。
  it('retries after entry creation fails', async () => {
    resolveBranchNameMock
      .mockRejectedValueOnce(new Error('git unavailable'))
      .mockResolvedValueOnce('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    await expect(state.getStatus('/retry', bridge)).rejects.toThrow(
      'git unavailable',
    );
    await expect(state.getStatus('/retry', bridge)).resolves.toEqual({
      v: 2,
      workspaceCwd: '/retry',
      branch: 'main',
    });
    expect(resolveBranchNameMock).toHaveBeenCalledTimes(2);
    expect(watchRepoBranchMock).toHaveBeenCalledOnce();
  });

  // 【補足】作業ツリー要約の各フィールドが v2 応答にマージされ、計算時刻 computedAt が付く。
  it('merges the working-tree summary into the v2 status', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      staged: 3,
      unstaged: 4,
      untracked: 5,
      conflicted: 7,
      stashCount: 6,
      operation: 'rebase',
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const status = await state.getStatus('/workspace', bridge, { wait: true });
    expect(status).toMatchObject({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      staged: 3,
      unstaged: 4,
      untracked: 5,
      conflicted: 7,
      stashCount: 6,
      operation: 'rebase',
    });
    expect(typeof status.computedAt).toBe('number');
  });

  // 【補足】rebase / merge などの進行中操作が無ければ operation プロパティ自体を含めない。
  it('omits operation when no operation is in progress', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: 'main',
      detached: false,
      hasHead: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      stashCount: 0,
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const status = await state.getStatus('/workspace', bridge, { wait: true });
    expect(status).not.toHaveProperty('operation');
  });

  // 【補足】detached HEAD では要約の branch が null になるが、表示には短い SHA を使う。
  it('prefers the watcher branch over the summary branch when detached', async () => {
    // resolveBranchName yields the short SHA for a detached HEAD; the summary
    // reports branch=null + detached. The chip should still show the SHA.
    // detached HEAD のとき resolveBranchName は短い SHA を返し、要約は branch=null かつ detached を
    // 報告する。UI のチップ表示には SHA を出し続けるべき。
    resolveBranchNameMock.mockResolvedValue('a1b2c3d');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue({
      branch: null,
      detached: true,
      hasHead: true,
      hasUpstream: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      stashCount: 0,
    });
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({
      branch: 'a1b2c3d',
      detached: true,
      hasHead: true,
    });
  });

  // 【補足】disposeWorkspace() は指定ワークスペースの監視だけを解除し、他は dispose() まで残す。
  it('disposes only the removed workspace watcher', async () => {
    const firstDispose = vi.fn();
    const secondDispose = vi.fn();
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock
      .mockResolvedValueOnce(firstDispose)
      .mockResolvedValueOnce(secondDispose);
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;
    await state.getStatus('/first', bridge);
    await state.getStatus('/second', bridge);

    state.disposeWorkspace('/first');
    await vi.waitFor(() => expect(firstDispose).toHaveBeenCalledOnce());
    expect(secondDispose).not.toHaveBeenCalled();

    state.dispose();
    await vi.waitFor(() => expect(secondDispose).toHaveBeenCalledOnce());
  });

  // 【補足】競合状態の検証: 作成中のエントリを破棄し、同じパスで新しいエントリを作った後に
  // 古い作成処理が失敗しても、新しいエントリを消してしまわないこと（2 回目以降は新エントリを再利用）。
  it('keeps a replacement entry when the disposed creation later fails', async () => {
    let rejectFirst!: (error: Error) => void;
    const firstBranch = new Promise<string>((_resolve, reject) => {
      rejectFirst = reject;
    });
    resolveBranchNameMock
      .mockReturnValueOnce(firstBranch)
      .mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(vi.fn());
    const state = new WorkspaceGitState();
    const bridge = {
      publishWorkspaceEvent: vi.fn(),
    } satisfies WorkspaceEventPublisher;

    const first = state.getStatus('/same', bridge);
    state.disposeWorkspace('/same');
    await expect(state.getStatus('/same', bridge)).resolves.toMatchObject({
      branch: 'main',
    });
    rejectFirst(new Error('old watcher failed'));
    await expect(first).rejects.toThrow('old watcher failed');

    await expect(state.getStatus('/same', bridge)).resolves.toMatchObject({
      branch: 'main',
    });
    expect(resolveBranchNameMock).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  // 【補足】キャッシュが空（コールド）の初回はブランチだけを即返し、裏の計算完了後に
  // git_status_changed を配信する。以後（ウォーム）は詳細付きの最新状態を即返す。
  it('serves branch-only on a cold cache, then publishes the computed summary', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 2 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    // Fast path: last-known (nothing yet) without waiting for `git status`.
    // 高速経路: `git status` を待たずに最後に分かっている状態（まだ何も無い）を返す。
    await expect(state.getStatus('/workspace', bridge)).resolves.toEqual({
      v: 2,
      workspaceCwd: '/workspace',
      branch: 'main',
    });

    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({
          workspaceCwd: '/workspace',
          branch: 'main',
          staged: 2,
        }),
      }),
    );

    // Warm cache: the fast path now returns the enriched last-known status.
    // キャッシュが温まった後: 高速経路は詳細付きの最後の状態を返すようになる。
    const warm = await state.getStatus('/workspace', bridge);
    expect(warm).toMatchObject({ staged: 2 });
    expect(typeof warm.computedAt).toBe('number');
    state.dispose();
  });

  // 【補足】間引き時間（throttle）を過ぎると再計算するが、内容が同じなら再配信しない。
  // Date だけを偽タイマーにして（toFake: ['Date']）時刻を進め、間引きを越えさせている。
  it('publishes a follow-up event only when the summary changes', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 1 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Past the throttle window: a refresh runs but an unchanged summary
      // must not re-publish (clients poll on a 30s cadence; a per-poll event
      // would needlessly re-render).
      //
      // 日本語
      // 間引き時間の後: 再計算は走るが、変化の無い要約を再配信してはならない（クライアントは 30 秒間隔で
      // ポーリングするので、ポーリングごとにイベントを出すと無駄な再描画が起きる）。
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);

      getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 3 }));
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({ staged: 3 }),
      });
    } finally {
      vi.useRealTimers();
    }
    state.dispose();
  });

  // 【補足】最初のコミットで hasHead だけが false→true に変わった場合も配信する。一方、
  // 要約に hasHead が欠けているだけ（片側の欠落）は変化とみなさない。
  it('publishes when the only delta is hasHead (the first commit)', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ hasHead: false }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // The first commit flips hasHead without touching any counter; the
      // worktree default waits for exactly this transition.
      // 最初のコミットはカウンター類を変えずに hasHead だけを反転させる。worktree の既定動作は
      // まさにこの遷移を待っている。
      getGitWorkingTreeStatusMock.mockResolvedValue(summary({ hasHead: true }));
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2),
      );
      expect(publishWorkspaceEvent).toHaveBeenLastCalledWith({
        type: 'git_status_changed',
        data: expect.objectContaining({ hasHead: true }),
      });

      // One-sided absence is not a change: a summary omitting the field
      // must not storm against the cached hasHead:true.
      // 片側だけの欠落は変化ではない。このフィールドを省いた要約が、キャッシュ済みの
      // hasHead:true に対してイベントを連発してはならない。
      const withoutHasHead = summary({ hasHead: true });
      delete (withoutHasHead as Partial<GitWorkingTreeStatus>).hasHead;
      getGitWorkingTreeStatusMock.mockResolvedValue(withoutHasHead);
      vi.setSystemTime(Date.now() + 2_000);
      await state.getStatus('/workspace', bridge);
      await vi.waitFor(() =>
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(3),
      );
      expect(publishWorkspaceEvent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    state.dispose();
  });

  // 【補足】同時に来た複数の呼び出しは 1 つの計算を共有し、間引き時間内の再呼び出しでは再計算しない。
  it('shares one in-flight computation across concurrent fast callers', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary());
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    await Promise.all([
      state.getStatus('/workspace', bridge),
      state.getStatus('/workspace', bridge),
      state.getStatus('/workspace', bridge),
    ]);
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1),
    );

    // Within the throttle window another fast call does not refresh again.
    // 間引き時間内の別の高速呼び出しでは再計算しない。
    await state.getStatus('/workspace', bridge);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    state.dispose();
  });

  // 【補足】wait:true は、高速経路が始めた実行中の計算があればそれに合流し、2 つ目を起動しない。
  it('wait:true joins an already in-flight fast-path refresh', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    // Fast path kicks a background refresh, setting statusPromise.
    // 高速経路が裏で再計算を始め、statusPromise を設定する。
    const fastPromise = state.getStatus('/workspace', bridge);
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1),
    );

    // wait:true should join the in-flight computation, not spawn a second one.
    // wait:true は実行中の計算に合流すべきで、2 つ目を起動してはならない。
    const waitPromise = state.getStatus('/workspace', bridge, { wait: true });

    resolveGit(summary({ staged: 3 }));

    const [fast, wait] = await Promise.all([fastPromise, waitPromise]);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    expect(fast.branch).toBe('main');
    expect(wait.staged).toBe(3);
    state.dispose();
  });

  // 【補足】wait:true は計算完了まで解決せず、間引き時間内でも毎回新しく計算する。
  it('wait:true awaits a fresh computation and bypasses the throttle', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge } = bridgeWith();

    let settled = false;
    const pending = state
      .getStatus('/workspace', bridge, { wait: true })
      .then((status) => {
        settled = true;
        return status;
      });
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalled(),
    );
    expect(settled).toBe(false);

    resolveGit(summary({ ahead: 4 }));
    await expect(pending).resolves.toMatchObject({ ahead: 4 });

    // A second wait:true right after still forces a fresh computation.
    // 直後の 2 回目の wait:true でも、新しい計算を強制する。
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ ahead: 5 }));
    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ ahead: 5 });
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
    state.dispose();
  });

  // 【補足】再計算が失敗したらキャッシュ済みの状態を返し、イベントは出さず、標準エラーにだけログを出す。
  it('keeps the cached summary and stays silent when a refresh fails', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValueOnce(summary({ staged: 1 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ staged: 1 });
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);

    getGitWorkingTreeStatusMock.mockRejectedValueOnce(
      new Error('git exploded'),
    );
    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ staged: 1 });
    expect(publishWorkspaceEvent).toHaveBeenCalledTimes(1);
    expect(writeStderrLineSafeMock).toHaveBeenCalledWith(
      expect.stringContaining('git status failed'),
    );
    state.dispose();
  });

  // 【補足】dispose() 後に完了した計算結果は配信しない（破棄済みワークスペースのイベントを出さない）。
  it('does not publish when a refresh finishes after dispose', async () => {
    let resolveGit!: (value: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise<GitWorkingTreeStatus | null>((resolve) => {
          resolveGit = resolve;
        }),
    );
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    const pending = state.getStatus('/workspace', bridge, { wait: true });
    await vi.waitFor(() =>
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalled(),
    );
    state.dispose();
    resolveGit(summary({ staged: 5 }));
    await pending;
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】dispose() 後に監視コールバックが遅れて発火しても git_branch_changed を出さない。
  it('does not publish git_branch_changed when the watcher fires after dispose', async () => {
    let onChange: (() => void) | undefined;
    const dispose = vi.fn();
    resolveBranchNameMock
      .mockResolvedValueOnce('main')
      .mockResolvedValueOnce('feature');
    watchRepoBranchMock.mockImplementation(async (_cwd, callback) => {
      onChange = callback;
      return dispose;
    });
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();

    await state.getStatus('/workspace', bridge);
    state.dispose();
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());

    onChange?.();
    await vi.waitFor(() =>
      expect(resolveBranchNameMock).toHaveBeenCalledTimes(2),
    );
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】イベント配信（SSE）が例外を投げても、キャッシュ更新と wait:true の応答は正常に完了する。
  it('keeps the cache and resolves wait:true when publishWorkspaceEvent throws', async () => {
    resolveBranchNameMock.mockResolvedValue('main');
    watchRepoBranchMock.mockResolvedValue(() => {});
    getGitWorkingTreeStatusMock.mockResolvedValue(summary({ staged: 2 }));
    const state = new WorkspaceGitState();
    const { bridge, publishWorkspaceEvent } = bridgeWith();
    publishWorkspaceEvent.mockImplementationOnce(() => {
      throw new Error('sse down');
    });

    await expect(
      state.getStatus('/workspace', bridge, { wait: true }),
    ).resolves.toMatchObject({ staged: 2 });

    const fast = await state.getStatus('/workspace', bridge);
    expect(fast.computedAt).toBeDefined();
    state.dispose();
  });
});
