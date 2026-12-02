// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChangeOverview } from './useChangeOverview';

// 【補足】このファイルの役割: useChangeOverview.ts（「変更概要」パネル ChangeOverviewPanel.tsx 用の React フック）
// のテスト。フックは daemon の各 API を呼び、セッションの成果を「納品単位」に組み立てる:
// - 未コミット変更（workspaceGitDiff）
// - セッションに紐付いた PR（sessionStatus の prs → workspaceGitHubPullRequestFiles）
// - PR に含まれないローカルコミット（workspaceGitLog の範囲 + workspaceGitCommitDetail）
// 中心的な論点は「ローカルコミットを列挙する範囲（境界）の決め方」で、セッション開始前の履歴や
// PR に既に含まれるコミット、上流から取り込んだコミットを、このセッションの作業として誤って再列挙しないこと。
// テスト名にある R4-1 などはレビュー指摘番号【推測】。
//
// 【補足】モックの構成: vi.hoisted() で作った値は vi.mock() のファクトリ（import より先に実行される）から
// 参照できる。daemon-react-sdk の useWorkspace() を差し替え、client と capabilities.features を返す。
// features に 'workspace_github_pr_files'（PR ファイル取得 API）と 'workspace_git_log_exclude_refs'
// （git log の除外 ref 指定）があるかで、フックの分岐が変わる。

const mock = vi.hoisted(() => ({
  workspaceByCwd: vi.fn(),
  sessionStatus: vi.fn(),
  features: ['workspace_github_pr_files'] as string[],
}));
const client = {
  workspaceByCwd: mock.workspaceByCwd,
  sessionStatus: mock.sessionStatus,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client, capabilities: { features: mock.features } }),
}));

// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() 内での更新を前提にテスト用の挙動をとる
// （act 外の更新に警告を出す）。Host はフックを呼んで戻り値を output に書き出すだけのテスト用コンポーネント。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let output: ReturnType<typeof useChangeOverview>;

function Host({ cwd = '/work', session }: { cwd?: string; session?: string }) {
  output = useChangeOverview(cwd, session);
  return null;
}

// 【補足】未コミット変更の応答と、PR 番号ごとのファイル一覧応答（headSha = PR の先頭コミット）のフィクスチャ。
const gitDiff = {
  v: 1,
  workspaceCwd: '/work',
  available: true,
  files: [{ path: 'pending.ts', added: 2, removed: 0 }],
  filesCount: 1,
  linesAdded: 2,
  linesRemoved: 0,
  hiddenCount: 0,
};

function prFiles(number: number) {
  return {
    v: 1,
    workspaceCwd: '/work',
    available: true,
    files: [{ path: `pr${number}.ts`, additions: 5, deletions: 1 }],
    hiddenCount: 0,
    additions: 5,
    deletions: 1,
    headSha: `head${number}`,
  };
}

// 【補足】各テストの既定状態: React のルートを作り、セッションには PR 2 件・ベースブランチ origin/main・
// worktree '/work/wt' がある。workspaceByCwd() は git 系 API のモック群を返し、ローカルコミットは c9 の 1 件。
// 各テストは必要な部分だけ mockResolvedValue / mockReturnValue で上書きする。
beforeEach(() => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mock.features = [
    'workspace_github_pr_files',
    'workspace_git_log_exclude_refs',
  ];
  mock.sessionStatus.mockReset().mockResolvedValue({
    prs: [
      { number: 1, url: 'https://github.com/o/r/pull/1' },
      { number: 2, url: 'https://github.com/o/r/pull/2' },
    ],
    branch: { name: 'feat', baseBranch: 'origin/main' },
    worktree: { path: '/work/wt' },
  });
  mock.workspaceByCwd.mockReturnValue({
    workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
    workspaceGitHubPullRequestFiles: vi
      .fn()
      .mockImplementation((number: number) => Promise.resolve(prFiles(number))),
    workspaceGitLog: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/work',
      available: true,
      entries: [
        { sha: 'c9', shortSha: 'c9', subject: 'loose', parents: ['head2'] },
      ],
      hasMore: false,
    }),
    workspaceGitCommitDetail: vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/work',
      available: true,
      files: [{ path: 'loose.ts', added: 1, removed: 0, isBinary: false }],
      filesCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
    }),
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});

// 【補足】セッション 's1' で Host を描画し、非同期の読み込みが終わる（loading が false になる）まで待つ。
async function renderAndSettle() {
  await act(async () => root.render(<Host session="s1" />));
  await vi.waitFor(() => expect(output.loading).toBe(false));
}

describe('useChangeOverview', () => {
  // 【補足】基本ケース: 未コミット → 新しく紐付いた順の PR（pr:2, pr:1）→ ローカルコミット（commit:c9）の
  // 順で納品単位が並び、PR 単位は ready 状態で行数を持つことを確認する。
  it('assembles uncommitted, newest-bound-first PR, and commit-fallback units', async () => {
    await renderAndSettle();
    expect(output.gitAvailable).toBe(true);
    expect(output.units.map((unit) => unit.id)).toEqual([
      'uncommitted',
      'pr:2',
      'pr:1',
      'commit:c9',
    ]);
    const pr2 = output.units.find((unit) => unit.id === 'pr:2');
    expect(pr2).toMatchObject({ kind: 'pr', state: 'ready', additions: 5 });
    expect(output.commitsTruncated).toBe(false);
  });

  // 【補足】セッションが git worktree で作業している場合、git の問い合わせはワークスペース cwd ではなく worktree のパスで行う。
  it('uses the session worktree cwd for git queries', async () => {
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitDiff).toHaveBeenCalledWith('/work/wt', 's1');
  });

  // 【補足】開始コミットが無ければベースブランチを起点に 'origin/main..HEAD' で git log を引く（最大 20 件・offset 0）。
  it('scopes the commit fallback to the base branch when no start commit is recorded', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      branch: { name: 'feat', baseBranch: 'origin/main' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1', excludeRefs: ['origin/main'] },
    );
  });

  // 【補足】branch.baseCommit（セッション開始時のコミット）があれば、ベースブランチより優先して範囲の起点にする。
  it('prefers the session start commit as the fallback boundary', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      branch: { name: 'feat', baseBranch: 'origin/main', baseCommit: 'base0' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'base0..HEAD',
      { sessionId: 's1', excludeRefs: ['origin/main'] },
    );
  });

  // 【補足】branch 情報が無い worktree セッションでは、worktree.baseCommit（worktree 作成時のコミット）を起点にする。
  it('uses the worktree base commit as the fallback boundary', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      worktree: { path: '/work/wt', baseCommit: 'wtbase' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'wtbase..HEAD',
      { sessionId: 's1' },
    );
  });

  it('uses a plain session top-level base commit as the fallback boundary', async () => {
    // A plain session has no branch/worktree meta; its start commit is the
    // HEAD captured at creation, projected top-level on the summary.
    // 通常のセッションには branch/worktree のメタ情報が無い。その開始コミットは作成時に記録した HEAD で、
    // セッション概要のトップレベル（baseCommit）に載っている。
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      baseCommit: 'plainbase',
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work',
      'plainbase..HEAD',
      { sessionId: 's1' },
    );
  });

  it('prefers the session creation start over a later worktree creation tip (R6-1)', async () => {
    // A plain session recorded start S, then committed A,B (HEAD moved to T)
    // and handed off into a worktree whose creation tip is T. The session's
    // own start S must win over worktree.baseCommit T, or the pre-handoff
    // S..T commits vanish from the panel for as long as it lives in the
    // worktree. Two distinct values pin the precedence, not just presence.
    // 通常セッションが開始コミット S を記録し、その後 A, B をコミット（HEAD は T に移動）してから、
    // 作成時の先端が T の worktree に引き継がれた。セッション自身の開始 S を worktree.baseCommit の T より
    // 優先しなければ、worktree にいる間ずっと引き継ぎ前の S..T のコミットがパネルから消えてしまう。
    // 2 つの異なる値を使うことで、「値があるか」だけでなく優先順位を固定している。
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      baseCommit: 'sessionstartS',
      worktree: { path: '/work/wt', baseCommit: 'handofftipT' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'sessionstartS..HEAD',
      { sessionId: 's1' },
    );
  });

  it('excludes the worktree base branch so upstream integration is not re-listed', async () => {
    // A worktree session has no branch meta; its base branch is carried on
    // worktree.baseBranch. Integrating upstream advances HEAD past the start
    // commit, so the base branch must join the exclusion set or those upstream
    // commits re-list as loose work.
    // worktree セッションには branch メタ情報が無く、ベースブランチは worktree.baseBranch に載る。
    // 上流を取り込むと HEAD は開始コミットより先へ進むので、ベースブランチも除外集合に加えなければ、
    // それらの上流コミットが未整理の作業として再列挙されてしまう。
    // 【補足】除外集合には PR の head（head1）も含まれる（PR に含まれるコミットを重複表示しないため）。
    mock.sessionStatus.mockResolvedValue({
      prs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      worktree: {
        path: '/work/wt',
        baseCommit: 'wtbase',
        baseBranch: 'origin/main',
      },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'wtbase..HEAD',
      { sessionId: 's1', excludeRefs: ['head1', 'origin/main'] },
    );
  });

  it('excludes the remote-tracking ref of a local base branch (integration advances origin/main, not main)', async () => {
    // The recorded baseBranch is the LOCAL name (main); integrating upstream
    // only advances a remote-tracking ref. The remote-tracking refs under both
    // documented remotes (origin for a standard clone, upstream for a fork)
    // join the exclusion set — but NOT the local name itself, which would
    // subtract the session's own commits once local main absorbs them (R4-1).
    // 記録された baseBranch はローカル名（main）で、上流の取り込みで進むのはリモート追跡 ref だけ。
    // 文書化された 2 つのリモート（標準的な clone なら origin、fork なら upstream）配下のリモート追跡 ref を
    // 除外集合に加える。ただしローカル名そのものは加えない。ローカルの main がセッションのコミットを
    // 取り込んだ時点で、セッション自身のコミットまで差し引いてしまうため（R4-1）。
    mock.sessionStatus.mockResolvedValue({
      prs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      branch: { name: 'feat/x', baseBranch: 'main', baseCommit: 'base0' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work',
      'base0..HEAD',
      {
        sessionId: 's1',
        excludeRefs: ['head1', 'origin/main', 'upstream/main'],
      },
    );
  });

  it('excludes upstream/<base> so a fork integrating from upstream is narrowed', async () => {
    // Fork layout (CONTRIBUTING): origin is the personal fork, integration
    // comes from upstream/main. Excluding only origin/main would subtract the
    // fork's stale main, not the integrated upstream commits; upstream/main
    // must be in the exclusion set. The log route drops whichever remote ref
    // is absent locally, so the present one still narrows the window.
    // fork 構成（CONTRIBUTING 参照）: origin は個人の fork で、取り込みは upstream/main から来る。
    // origin/main だけを除外すると fork の古い main を差し引くだけで、取り込んだ上流コミットは残る。
    // したがって upstream/main も除外集合に必要。log ルートはローカルに存在しないリモート ref を
    // 捨てるので、存在する方の ref で範囲は引き続き絞り込まれる。
    mock.sessionStatus.mockResolvedValue({
      prs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      worktree: {
        slug: 'wt',
        path: '/work/wt',
        branch: 'feat',
        baseBranch: 'main',
        baseCommit: 'base0',
      },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'base0..HEAD',
      {
        sessionId: 's1',
        excludeRefs: ['head1', 'origin/main', 'upstream/main'],
      },
    );
  });

  it('never excludes the local base name, which absorbs the session commits (R4-1)', async () => {
    // Once local main absorbs the session's work (a local merge of the session
    // branch), `--not main` covers the session's own commits and empties the
    // window — the panel would report no committed work. Only the remote-
    // tracking refs (which lag the unpushed session commits) may be excluded.
    // ローカルの main がセッションの作業を取り込むと（セッションブランチのローカルマージ）、`--not main` は
    // セッション自身のコミットを覆ってしまい範囲が空になる — パネルはコミット済みの作業が無いと表示してしまう。
    // 除外してよいのは、未 push のセッションコミットより遅れているリモート追跡 ref だけ。
    mock.sessionStatus.mockResolvedValue({
      prs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      branch: { name: 'feat/x', baseBranch: 'main', baseCommit: 'base0' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    const call = ws.workspaceGitLog.mock.calls.find(
      (c: unknown[]) => c[3] === 'base0..HEAD',
    );
    expect(call).toBeDefined();
    const excludeRefs = (call![4] as { excludeRefs?: string[] }).excludeRefs;
    expect(excludeRefs).not.toContain('main');
    expect(excludeRefs).toContain('origin/main');
  });

  it('excludes commits reachable from every bound PR head when supported', async () => {
    // Reachability exclusion (not a single-head boundary) drops each PR's own
    // commits, including for merged or incomparable heads.
    // 到達可能性による除外（単一の head を境界にするのではなく）で、各 PR 自身のコミットを落とす。
    // マージ済みや比較不能な head の場合も同様。
    // 【補足】紐付いたすべての PR の head（head2, head1）とベースブランチを excludeRefs に渡すことを確認する。
    mock.features = [
      'workspace_github_pr_files',
      'workspace_git_log_exclude_refs',
    ];
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1', excludeRefs: ['head2', 'head1', 'origin/main'] },
    );
  });

  // 【補足】PR のファイル取得が失敗したらその PR 単位は 'unavailable' になる。さらにローカルコミット列挙も抑止する。
  it('marks a PR unit unavailable when its file fetch fails', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          number === 2
            ? Promise.reject(new Error('404'))
            : Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    const pr2 = output.units.find((unit) => unit.id === 'pr:2');
    expect(pr2).toMatchObject({ kind: 'pr', state: 'unavailable' });
    // PR 2 resolved no head, so its commits could sit inside any window the
    // older PR's head defines; suppress the fallback rather than re-list that
    // already-delivered work as loose commits.
    // PR 2 は head を解決できなかったので、そのコミットは古い PR の head が定める範囲のどこにでも
    // 入り得る。既に納品済みの作業を未整理のコミットとして再列挙するより、フォールバックを抑止する。
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).not.toContain('commit');
  });

  // 【補足】git リポジトリでないワークスペースでは gitAvailable: false・単位なしとし、PR 取得もしない。
  it('reports gitAvailable:false for a non-git workspace', async () => {
    const ws = {
      workspaceGitDiff: vi
        .fn()
        .mockResolvedValue({ ...gitDiff, available: false, files: [] }),
      workspaceGitHubPullRequestFiles: vi.fn(),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.gitAvailable).toBe(false);
    expect(output.units).toEqual([]);
    expect(ws.workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
  });

  // 【補足】daemon が PR ファイル取得の機能（capability）を広告していなければ、PR の取得をせず PR 単位も作らない。
  it('skips PR fetching when the capability is absent', async () => {
    mock.features = [];
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).not.toContain('pr');
  });

  // 【補足】PR のファイル一覧が上限で切られて hiddenCount がある場合、表示 1 件 + 隠れた 65 件 = 66 件と数える。
  it('counts hidden PR files toward the PR scope file count', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve({ ...prFiles(number), hiddenCount: 65 }),
        ),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    const pr1 = output.units.find((unit) => unit.id === 'pr:1');
    expect(pr1).toMatchObject({ filesCount: 66, hiddenCount: 65 });
  });

  // 【補足】PR の URL から取り出したリポジトリ（'github.com/o/r' など）を、PR ごとに API へ渡すこと
  // （別リポジトリの PR が紐付いていても正しいリポジトリで問い合わせる）。
  it('resolves each bound PR in its own repository', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [
        { number: 1, url: 'https://github.com/o/r/pull/1' },
        { number: 2, url: 'https://github.com/o/other/pull/2' },
      ],
      branch: { name: 'feat', baseBranch: 'origin/main' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      1,
      '/work/wt',
      's1',
      'github.com/o/r',
    );
    expect(ws.workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      2,
      '/work/wt',
      's1',
      'github.com/o/other',
    );
  });

  // 【補足】未コミット差分の取得が例外を投げたら、「git ではない」とは区別して loadFailed（再試行可能な失敗）とする。
  it('reports a retryable loadFailed when the git diff fetch throws', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockRejectedValue(new Error('timeout')),
      workspaceGitHubPullRequestFiles: vi.fn(),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.loadFailed).toBe(true);
    expect(output.gitAvailable).toBe(true);
    expect(output.units).toEqual([]);
  });

  // 【補足】紐付いた PR の head がどれも解決できない場合、PR のコミットを除外できないのでローカルコミット列挙を抑止する。
  it('suppresses the commit fallback when bound PRs resolve no head', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockRejectedValue(new Error('gh missing')),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).not.toContain('commit');
  });

  // 【補足】戻り値の refresh() を呼ぶと再取得が走ることを確認する。
  it('refetches when refresh is called', async () => {
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitDiff).toHaveBeenCalledTimes(1);
    await act(async () => {
      output.refresh();
    });
    await vi.waitFor(() =>
      expect(ws.workspaceGitDiff).toHaveBeenCalledTimes(2),
    );
  });

  // 【補足】セッション概要（sessionStatus）の取得が失敗した場合も loadFailed とし、単位は空にする。
  it('reports loadFailed when the session summary fetch rejects', async () => {
    mock.sessionStatus.mockRejectedValue(new Error('daemon busy'));
    await renderAndSettle();
    expect(output.loadFailed).toBe(true);
    expect(output.gitAvailable).toBe(true);
    expect(output.units).toEqual([]);
  });

  // 【補足】daemon の失敗理由（gh コマンドが使えない = 'cli'）を、unavailable な PR 単位の unavailableCause に引き継ぐ。
  it('carries the daemon failure cause into an unavailable PR unit', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi.fn().mockRejectedValue({
        status: 502,
        body: { code: 'github_cli_unavailable' },
      }),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    const pr1 = output.units.find((unit) => unit.id === 'pr:1');
    expect(pr1).toMatchObject({
      kind: 'pr',
      state: 'unavailable',
      unavailableCause: 'cli',
    });
  });

  // 【補足】未コミット変更のバイナリファイル行に isBinary を付ける（パネルが "+0 -0" でなく印を表示するため）。
  it('marks binary uncommitted rows so the panel can render a marker', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue({
        ...gitDiff,
        files: [{ path: 'logo.png', added: 0, removed: 0, isBinary: true }],
      }),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockRejectedValue(new Error('n/a')),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    const uncommitted = output.units.find(
      (unit) => unit.kind === 'uncommitted',
    );
    expect(uncommitted!.files[0]).toMatchObject({
      path: 'logo.png',
      isBinary: true,
    });
  });

  // 【補足】PR の紐付け元（source）が 'review'（レビューしただけの PR）のものは納品単位から除き、
  // 'create'（このセッションが作った PR）や source 無し（旧形式）のものは残すことを確認する。
  it('excludes review-provenance bindings but keeps create/legacy ones', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [
        { number: 1, url: 'https://github.com/o/r/pull/1', source: 'create' },
        { number: 2, url: 'https://github.com/o/r/pull/2', source: 'review' },
        { number: 3, url: 'https://github.com/o/r/pull/3' },
      ],
      branch: { name: 'feat', baseBranch: 'origin/main' },
    });
    await renderAndSettle();
    const prIds = output.units
      .filter((unit) => unit.kind === 'pr')
      .map((unit) => unit.id);
    expect(prIds).toEqual(['pr:3', 'pr:1']);
  });

  it('still shows the commit fallback when the files capability is absent', async () => {
    // Bound PRs come from the session sidecar, which is not gated by the files
    // capability; with no PR unit produced there is no head to duplicate, so
    // the loose commits must not be suppressed. With a base branch known the
    // back-compat degradation still issues the base-branch window.
    // 紐付いた PR はセッションのサイドカー（付随データ）から来るので、ファイル取得の機能有無では制限されない。
    // PR 単位が作られなければ重複し得る head も無いので、未整理のコミットを抑止してはならない。
    // ベースブランチが分かっていれば、後方互換のための縮退動作としてベースブランチ起点の範囲で問い合わせる。
    mock.features = [];
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1' },
    );
    expect(output.units.map((unit) => unit.kind)).toContain('commit');
  });

  it('suppresses the unscoped walk when bound PRs exist without the files capability', async () => {
    // Without the files capability the bindings render no PR units (the files
    // fetch is gated off, prResults stays empty). This mock also records no
    // boundary, so the fallback suppresses via the no-boundary rule — no
    // unscoped walk is issued. The bound-PR discriminator itself (files
    // present, exclude absent, a boundary recorded) is pinned separately by
    // the capability-skew test below; here we pin that the files fetch stays
    // gated and no range-less walk leaks when bindings exist without it.
    // ファイル取得の機能が無い場合、紐付けがあっても PR 単位は描画されない（ファイル取得が無効化され、
    // prResults は空のまま）。このモックは境界も記録していないので、フォールバックは「境界なし」の規則で
    // 抑止され、範囲指定なしの走査は行われない。紐付き PR の判別条件そのもの（ファイル機能あり・除外機能なし・
    // 境界あり）は下の機能のずれ（capability skew）のテストで別途固定している。ここでは、ファイル取得が
    // 無効化されたままであることと、紐付けがあるのに機能が無いときに範囲なしの走査が漏れ出ないことを固定する。
    mock.features = [];
    mock.sessionStatus.mockResolvedValue({
      prs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      branch: { name: 'feat' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).toEqual(['uncommitted']);
    expect(output.loadFailed).toBe(false);
  });

  // 【補足】git log が上限 20 件で打ち切られた（hasMore: true）ことを commitsTruncated として表に出す。
  it('surfaces commit-window truncation from log.hasMore', async () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      sha: `c${i}`,
      shortSha: `c${i}`,
      subject: `loose ${i}`,
      parents: ['head2'],
    }));
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/work',
        available: true,
        entries,
        hasMore: true,
      }),
      workspaceGitCommitDetail: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/work',
        available: true,
        files: [{ path: 'loose.ts', added: 1, removed: 0, isBinary: false }],
        filesCount: 1,
        linesAdded: 1,
        linesRemoved: 0,
      }),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.commitsTruncated).toBe(true);
  });

  // 【補足】未コミット単位は、表示されるファイル行が 1 件でも、合計の行数・ファイル数（60）・隠れた件数（59）を
  // daemon の集計値どおりに持つことを、オブジェクト全体の一致で確認する。
  it('maps the uncommitted unit as a whole, including a capped hiddenCount', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue({
        ...gitDiff,
        files: [{ path: 'a.ts', added: 7, removed: 3, isBinary: false }],
        filesCount: 60,
        linesAdded: 70,
        linesRemoved: 30,
        hiddenCount: 59,
      }),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockRejectedValue(new Error('n/a')),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValue({ entries: [], hasMore: false }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    const uncommitted = output.units.find(
      (unit) => unit.kind === 'uncommitted',
    );
    expect(uncommitted).toEqual({
      kind: 'uncommitted',
      id: 'uncommitted',
      files: [{ path: 'a.ts', additions: 7, deletions: 3, isBinary: false }],
      additions: 70,
      deletions: 30,
      filesCount: 60,
      hiddenCount: 59,
    });
  });

  // 【補足】ベースブランチ名が daemon の範囲許可リスト外（'feat@2026'）なら、git log 自体を呼ばない。
  it('skips the commit fallback for a base branch outside the range whitelist', async () => {
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      branch: { name: 'feat', baseBranch: 'feat@2026' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    // The null sentinel must skip the fetch: an omitted range would run an
    // unscoped git log and re-list pre-session history as this session's work.
    // 番兵値 null は取得自体をスキップさせなければならない。範囲を省略すると範囲指定なしの git log が走り、
    // セッション開始前の履歴をこのセッションの作業として再列挙してしまう。
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).toEqual(['uncommitted']);
    expect(output.loadFailed).toBe(false);
  });

  it('suppresses the fallback when no boundary is known (no unscoped walk)', async () => {
    // R7-1: a session with no start commit and no base branch must NOT walk
    // HEAD unscoped — that re-lists the repository's pre-session history as
    // this session's loose work. With no trustworthy boundary, suppress.
    // R7-1: 開始コミットもベースブランチも無いセッションは、HEAD から範囲指定なしで辿ってはならない —
    // リポジトリのセッション開始前の履歴を、このセッションの未整理の作業として再列挙してしまうため。
    // 信頼できる境界が無いなら抑止する。
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      branch: { name: 'feat' },
      worktree: { path: '/work/wt' },
    });
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).toEqual(['uncommitted']);
    expect(output.loadFailed).toBe(false);
  });

  // 【補足】git log の応答が available: false の場合は、空のセッションではなく再試行可能な失敗（loadFailed）とする。
  it('surfaces a retryable failure when the commit log is unavailable', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn().mockResolvedValue({
        v: 1,
        available: false,
        entries: [],
        hasMore: false,
      }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.loadFailed).toBe(true);
    expect(output.units).toEqual([]);
  });

  // 【補足】コミット詳細の取得が失敗した場合も loadFailed とする（一部欠けた不完全な一覧を出さない）。
  it('surfaces a retryable failure when a commit detail fetch fails', async () => {
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn().mockResolvedValue({
        v: 1,
        available: true,
        entries: [
          { sha: 'c9', shortSha: 'c9', subject: 'loose', parents: ['head2'] },
        ],
        hasMore: false,
      }),
      workspaceGitCommitDetail: vi
        .fn()
        .mockRejectedValue(new Error('detail down')),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.loadFailed).toBe(true);
    expect(output.units).toEqual([]);
  });

  // 【補足】セッション ID が無い場合は sessionStatus を呼ばず、ワークスペース cwd で未コミット差分を取得する。
  it('skips the session summary and uses the workspace cwd when session-less', async () => {
    await act(async () => root.render(<Host />));
    await vi.waitFor(() => expect(output.loading).toBe(false));
    expect(mock.sessionStatus).not.toHaveBeenCalled();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitDiff).toHaveBeenCalledWith('/work', undefined);
  });

  it('suppresses the fallback when a merged PR leaves no baseline', async () => {
    // Bound PRs but no start commit and no base branch: no trustworthy
    // boundary, so skip the fetch rather than walk HEAD unscoped and re-list
    // PR-covered or pre-session commits as loose work.
    // 紐付いた PR はあるが開始コミットもベースブランチも無い: 信頼できる境界が無いので、HEAD から範囲指定なしで
    // 辿って PR に含まれるコミットやセッション開始前のコミットを未整理の作業として再列挙するより、取得を省略する。
    mock.sessionStatus.mockResolvedValue({
      prs: [
        { number: 1, url: 'https://github.com/o/r/pull/1' },
        { number: 2, url: 'https://github.com/o/r/pull/2' },
      ],
      branch: { name: 'feat' },
      worktree: { path: '/work/wt' },
    });
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn(),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).not.toContain('commit');
    expect(output.loadFailed).toBe(false);
  });

  it('surfaces a retryable failure when the commit log fetch throws', async () => {
    // A thrown fetch is not "no loose commits": a session that made 20
    // commits must not report none just because /git/log returned a 504.
    // 取得時の例外は「未整理のコミットが無い」ことを意味しない: 20 件コミットしたセッションが、
    // /git/log が 504 を返しただけで「無し」と報告してはならない。
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn().mockRejectedValue(new Error('504')),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(output.loadFailed).toBe(true);
    expect(output.gitAvailable).toBe(true);
    expect(output.units).toEqual([]);
  });

  it('surfaces a retryable failure when the boundary log stays unavailable after the no-exclusion retry', async () => {
    // An unavailable log (e.g. the start commit itself is not in the object
    // database) is a retryable failure, not an empty session. The hook retries
    // once without excludeRefs; when that is unavailable too it surfaces the
    // failure rather than walking HEAD unscoped.
    // log が利用不可（例: 開始コミット自体がオブジェクトデータベースに無い）なのは再試行可能な失敗であり、
    // 空のセッションではない。フックは excludeRefs なしで 1 回だけ再試行し、それも利用不可なら、
    // HEAD から範囲指定なしで辿るのではなく失敗を表に出す。
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi.fn().mockResolvedValue({
        v: 1,
        available: false,
        entries: [],
        hasMore: false,
      }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(ws.workspaceGitLog).toHaveBeenCalledTimes(2);
    expect(ws.workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1' },
    );
    expect(output.loadFailed).toBe(true);
    expect(output.units).toEqual([]);
  });

  it('degrades to the no-exclusion window when the excluded log is unavailable', async () => {
    // The hook's degraded path: when the excluded log comes back unavailable
    // (an unsafe excluded ref fails closed, or the start commit itself is
    // absent from the object database), retry the same boundary window without
    // excludeRefs so the loose commits render instead of blanking every unit.
    // A merely missing bound PR head no longer reaches here as unavailable —
    // the log route's presence probe drops absent refs and keeps the present
    // exclusions (pinned in the core gitDiff suite). This PR's commits may
    // duplicate in the degraded window — the accepted residual.
    // フックの縮退経路: 除外付きの log が利用不可で返ってきたら（危険な除外 ref で安全側に失敗した、
    // または開始コミット自体がオブジェクトデータベースに無い場合）、同じ境界の範囲を excludeRefs なしで
    // 再試行し、全単位を空にする代わりに未整理のコミットを表示する。紐付いた PR の head が単に存在しない
    // だけの場合は、もうここに「利用不可」として来ない — log ルートの存在確認が無い ref を捨て、存在する
    // 除外は保つ（core の gitDiff テストスイートで固定済み）。縮退した範囲ではこの PR のコミットが重複
    // 表示されることがあるが、それは許容した残存リスク。
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi
        .fn()
        .mockImplementation((number: number) =>
          Promise.resolve(prFiles(number)),
        ),
      workspaceGitLog: vi
        .fn()
        .mockResolvedValueOnce({
          v: 1,
          available: false,
          entries: [],
          hasMore: false,
        })
        .mockResolvedValueOnce({
          v: 1,
          workspaceCwd: '/work',
          available: true,
          entries: [
            { sha: 'c9', shortSha: 'c9', subject: 'loose', parents: ['head2'] },
          ],
          hasMore: false,
        }),
      workspaceGitCommitDetail: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/work',
        available: true,
        files: [{ path: 'loose.ts', added: 1, removed: 0, isBinary: false }],
        filesCount: 1,
        linesAdded: 1,
        linesRemoved: 0,
      }),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(ws.workspaceGitLog).toHaveBeenCalledTimes(2);
    expect(ws.workspaceGitLog).toHaveBeenNthCalledWith(
      1,
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1', excludeRefs: ['head2', 'head1', 'origin/main'] },
    );
    expect(ws.workspaceGitLog).toHaveBeenNthCalledWith(
      2,
      20,
      0,
      '/work/wt',
      'origin/main..HEAD',
      { sessionId: 's1' },
    );
    expect(output.loadFailed).toBe(false);
    expect(output.units.map((unit) => unit.id)).toContain('commit:c9');
    expect(output.units.map((unit) => unit.id)).toContain('uncommitted');
  });

  it('keeps a legitimately empty excluded window empty (no over-retry, R8-1)', async () => {
    // A worktree session created at the origin/main tip authors nothing and the
    // user pulls: the excluded walk startS..HEAD --not origin/main is legitimately
    // empty (the pulled commits are foreign upstream, not this session's work).
    // Emptiness must NOT trigger a retry that drops the base-branch exclusion —
    // that would re-list the foreign commits as this session's commit units and
    // invert the upstream-integration guarantee. One call, no commit unit.
    // origin/main の先端で作られた worktree セッションが何もコミットせず、ユーザーが pull した場合:
    // 除外付きの走査 startS..HEAD --not origin/main が空なのは正当（pull したコミットは外部の上流であり、
    // このセッションの作業ではない）。空であることを理由に、ベースブランチの除外を外す再試行をしてはならない —
    // それをすると外部のコミットがこのセッションのコミット単位として再列挙され、上流取り込みに関する保証が
    // 逆転してしまう。呼び出しは 1 回、コミット単位は無し。
    mock.sessionStatus.mockResolvedValue({
      prs: [],
      worktree: {
        path: '/work/wt',
        baseCommit: 'startS',
        baseBranch: 'main',
      },
    });
    const ws = {
      workspaceGitDiff: vi.fn().mockResolvedValue(gitDiff),
      workspaceGitHubPullRequestFiles: vi.fn(),
      workspaceGitLog: vi.fn().mockResolvedValue({
        v: 1,
        available: true,
        entries: [],
        hasMore: false,
      }),
      workspaceGitCommitDetail: vi.fn(),
    };
    mock.workspaceByCwd.mockReturnValue(ws);
    await renderAndSettle();
    expect(ws.workspaceGitLog).toHaveBeenCalledTimes(1);
    expect(ws.workspaceGitLog).toHaveBeenCalledWith(
      20,
      0,
      '/work/wt',
      'startS..HEAD',
      { sessionId: 's1', excludeRefs: ['origin/main', 'upstream/main'] },
    );
    expect(output.loadFailed).toBe(false);
    expect(output.units.map((unit) => unit.kind)).toEqual(['uncommitted']);
  });

  it('suppresses the fallback when bound PR heads cannot be excluded (capability skew)', async () => {
    // A new client against an older daemon: the files capability is present
    // (PR units render with resolved heads) but the exclude capability is
    // absent. An unfiltered window would re-list those PRs' own commits as
    // loose work, so suppress the fallback rather than duplicate them.
    // 新しいクライアントと古い daemon の組み合わせ: ファイル取得の機能はある（PR 単位は解決済みの head 付きで
    // 描画される）が、除外の機能が無い。絞り込まない範囲ではそれらの PR 自身のコミットが未整理の作業として
    // 再列挙されるので、重複させるよりフォールバックを抑止する。
    mock.features = ['workspace_github_pr_files'];
    await renderAndSettle();
    const ws = mock.workspaceByCwd.mock.results[0]!.value;
    expect(ws.workspaceGitHubPullRequestFiles).toHaveBeenCalled();
    expect(ws.workspaceGitLog).not.toHaveBeenCalled();
    expect(output.units.map((unit) => unit.kind)).toEqual([
      'uncommitted',
      'pr',
      'pr',
    ]);
    expect(output.loadFailed).toBe(false);
  });
});
