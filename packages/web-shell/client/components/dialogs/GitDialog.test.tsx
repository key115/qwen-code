// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

// 【補足】このファイルの役割: Git 操作をタブでまとめた GitDialog（./GitDialog.tsx）の単体テスト。
// GitDialog は 1 つの DialogShell の中で Changes（diff）/ History（log）/ Pull requests（prs）/
// Worktrees / Commit のタブを切り替える。PR タブと Worktrees タブは、デーモンが
// capabilities.features で機能（'workspace_github_prs' / 'workspace_git_worktrees'）を
// 公開している場合だけ表示される。
// 検証内容: タブの ARIA セマンティクスと矢印キー操作、機能フラグによるタブ表示と
// フォールバック、worktree 用 gitCwd/sessionId の SDK 呼び出しへの転送、Commit タブでの
// コミット・プッシュ・PR 作成フォーム（ベースブランチ選択・AI による PR 文面生成など）。
// デーモン SDK の各 workspaceGit* メソッドはすべて vi.fn() でモックしている。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には scrollIntoView が無いため空関数で補う（polyfill）。
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

// 【補足】vi.hoisted() で、巻き上げられる vi.mock() ファクトリから参照できるモック群を作る。
// workspaceClient.workspaceByCwd() は毎回同じモック関数群を返す（参照の安定性が必要）。
// btwSession は本会話に影響しない「ついで質問（btw）」のサイドクエリで、GitDialog.tsx では
// LLM にコミットメッセージ等を生成させるのに使う。stale なセッション ID ならリトライする。
// mockState.capabilities はテストごとにデーモンの機能フラグを切り替えるための入れ物。
const {
  workspaceGitDiff,
  workspaceGitLog,
  workspaceGitHubPullRequests,
  workspaceGitCommit,
  workspaceGitPush,
  workspaceGitBranches,
  workspaceGitHubDefaultBranch,
  workspaceGit,
  workspaceGitHubCreatePullRequest,
  updateSessionMetadata,
  btwSession,
  workspaceGitWorktrees,
  listWorkspaceSessions,
  workspaceClient,
  mockState,
} = vi.hoisted(() => {
  const workspaceGitDiff = vi.fn();
  const workspaceGitLog = vi.fn();
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitCommit = vi.fn();
  const workspaceGitPush = vi.fn();
  const workspaceGitBranches = vi.fn();
  const workspaceGitHubDefaultBranch = vi.fn();
  const workspaceGit = vi.fn();
  const workspaceGitHubCreatePullRequest = vi.fn();
  const updateSessionMetadata = vi.fn();
  const btwSession = vi.fn();
  const workspaceGitWorktrees = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceClient = {
    btwSession,
    workspaceByCwd: () => ({
      workspaceGitDiff,
      workspaceGitDiffFile: vi.fn(),
      workspaceGitLog,
      workspaceGitCommitDetail: vi.fn(),
      workspaceGitHubPullRequests,
      workspaceGitCommit,
      workspaceGitPush,
      workspaceGitBranches,
      workspaceGitHubDefaultBranch,
      workspaceGit,
      workspaceGitHubCreatePullRequest,
      updateSessionMetadata,
      workspaceGitWorktrees,
      workspaceGitWorktreeStatus: vi.fn(),
      workspaceGitRemoveWorktree: vi.fn(),
      listWorkspaceSessions,
    }),
  };
  const mockState = { capabilities: undefined as unknown };
  return {
    workspaceGitDiff,
    workspaceGitLog,
    workspaceGitHubPullRequests,
    workspaceGitCommit,
    workspaceGitPush,
    workspaceGitBranches,
    workspaceGitHubDefaultBranch,
    workspaceGit,
    workspaceGitHubCreatePullRequest,
    updateSessionMetadata,
    btwSession,
    workspaceGitWorktrees,
    listWorkspaceSessions,
    workspaceClient,
    mockState,
  };
});

// 【補足】importOriginal で本物の SDK モジュールを読み込み、useWorkspace だけ差し替える
// 部分モック。他のエクスポート（型や補助関数）は本物のまま使える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: workspaceClient,
      capabilities: mockState.capabilities,
    }),
  };
});

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込む。
const { GitDialog } = await import('./GitDialog');

let container: HTMLDivElement;
let root: Root;

// 【補足】setTimeout(0) を act 内で待ち、モック Promise の解決と再描画を反映させる。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】initialView で最初に開くタブを指定して GitDialog を描画する。gitCwd/sessionId は
// セッションが git worktree 上で動いている場合の作業ディレクトリとセッション ID。
function mount(
  initialView: 'diff' | 'log' | 'prs' | 'worktrees' = 'diff',
  gitCwd?: string,
  sessionId?: string,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitDialog
          workspaceCwd="/repo"
          gitCwd={gitCwd}
          sessionId={sessionId}
          initialView={initialView}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】同じ root に再描画する（mockState.capabilities 変更後の反映に使う）。
function rerender(initialView: 'diff' | 'log' | 'prs' = 'diff') {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitDialog
          workspaceCwd="/repo"
          initialView={initialView}
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  mockState.capabilities = undefined;
});

describe('GitDialog', () => {
  // 【補足】タブを切り替えてもダイアログは 1 つのまま（開き直さない）で、タブの
  // aria-selected、パネルの role="tabpanel" と aria-labelledby（どのタブのパネルか）が
  // 正しく更新され、History タブ表示時に git log の取得が走ることを検証する。
  it('switches views inside one dialog with complete tab semantics', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount();
    await flush();

    const dialog = document.body.querySelector('[data-web-shell-dialog]');
    const historyTab = document.getElementById('git-dialog-tab-log');
    const panel = document.getElementById('git-dialog-panel');
    expect(dialog).toBeTruthy();
    expect(historyTab?.getAttribute('aria-selected')).toBe('false');
    expect(panel?.getAttribute('role')).toBe('tabpanel');
    expect(panel?.getAttribute('aria-labelledby')).toBe('git-dialog-tab-diff');

    await act(async () => {
      historyTab?.click();
    });
    await flush();

    expect(
      document.body.querySelectorAll('[data-web-shell-dialog]'),
    ).toHaveLength(1);
    expect(historyTab?.getAttribute('aria-selected')).toBe('true');
    expect(panel?.getAttribute('aria-labelledby')).toBe('git-dialog-tab-log');
    expect(workspaceGitLog).toHaveBeenCalledWith(50, 0, undefined, undefined, {
      all: false,
      search: undefined,
      sessionId: undefined,
    });
  });

  // 【補足】WAI-ARIA のタブパターンに従い、ArrowRight で次のタブへ移動・選択できることを検証する。
  it('supports arrow-key tab navigation', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount();
    await flush();

    const diffTab = document.getElementById('git-dialog-tab-diff');
    await act(async () => {
      diffTab?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    await flush();

    expect(
      document
        .getElementById('git-dialog-tab-log')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  // 【補足】GitDialog に渡した gitCwd/sessionId が、子の diff タブと log タブの
  // SDK 呼び出しへそのまま伝わることを検証する。
  it('forwards gitCwd to both diff and log SDK calls', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitLog.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      entries: [],
      hasMore: false,
    });
    mount('diff', '/worktrees/feature-x', 'session-worktree');
    await flush();

    expect(workspaceGitDiff).toHaveBeenCalledWith(
      '/worktrees/feature-x',
      'session-worktree',
    );

    const historyTab = document.getElementById('git-dialog-tab-log');
    await act(async () => {
      historyTab?.click();
    });
    await flush();

    expect(workspaceGitLog).toHaveBeenCalledWith(
      50,
      0,
      '/worktrees/feature-x',
      undefined,
      { all: false, search: undefined, sessionId: 'session-worktree' },
    );
  });

  // 【補足】PR タブは機能フラグ 'workspace_github_prs' があるときだけ表示・取得される
  // ことを検証する（古いデーモンには PR API が無いため、呼ぶとエラーになる）。
  it('shows the pull requests tab only when the daemon advertises the capability', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });

    // Without the capability: two tabs, no PR fetch.
    // （訳）機能フラグなし: タブは 2 つで、PR の取得も行わない。
    mount();
    await flush();
    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(workspaceGitHubPullRequests).not.toHaveBeenCalled();

    act(() => root.unmount());
    container.remove();

    // With the capability: third tab fetches and renders PRs.
    // （訳）機能フラグあり: 3 つ目のタブが PR を取得して描画する。
    mockState.capabilities = { features: ['workspace_github_prs'] };
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [
        {
          number: 42,
          title: 'Fix the flaky test',
          url: 'https://github.com/o/r/pull/42',
          author: 'octocat',
          headRefName: 'fix/flaky-test',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: Math.floor(Date.now() / 1000) - 120,
        },
      ],
    });
    mount('prs');
    await flush();

    const prsTab = document.getElementById('git-dialog-tab-prs');
    expect(prsTab?.getAttribute('aria-selected')).toBe('true');
    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('Fix the flaky test');
  });

  // 【補足】Worktrees タブも機能フラグ 'workspace_git_worktrees' があるときだけ表示され、
  // 無いのに worktrees ビューを要求すると diff ビューに落とされる（clamp）ことを検証する。
  it('shows the Worktrees tab only when the daemon advertises the capability', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    mount('worktrees');
    await flush();
    expect(document.getElementById('git-dialog-tab-worktrees')).toBeNull();
    // Without the capability the request clamps to the diff view.
    // （訳）機能フラグが無ければ、要求されたビューは diff ビューに切り詰められる。
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    act(() => root.unmount());
    container.remove();

    mockState.capabilities = { features: ['workspace_git_worktrees'] };
    workspaceGitWorktrees.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [
        {
          path: '/repo',
          head: 'a'.repeat(40),
          branch: 'main',
          detached: false,
          bare: false,
          isMain: true,
          isWorkspace: true,
        },
      ],
    });
    listWorkspaceSessions.mockResolvedValue([]);
    mount('worktrees');
    await flush();

    const tab = document.getElementById('git-dialog-tab-worktrees');
    expect(tab?.getAttribute('aria-selected')).toBe('true');
    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(1);
    // A row, not a phrase: "this workspace" is also a substring of the
    // "Git is not available for this workspace" placeholder, so asserting it
    // passes even when the tab renders nothing.
    // （訳）文言ではなく行で確認する: "this workspace" は「Git is not available for this workspace」
    // というプレースホルダーの部分文字列でもあるので、それを検証してもタブが何も描画しない
    // 場合でも通ってしまう。
    expect(
      document.body.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(1);
  });

  // 【補足】機能フラグが無いのに initialView='prs' で開いた場合、diff タブが選択されることを検証する。
  it('falls back to the diff view when PRs are requested without the capability', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    mount('prs');
    await flush();

    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  // 【補足】3 タブ構成で、端での矢印キーの折り返し（最後→最初、最初→最後）と
  // Home/End による両端へのジャンプを検証する。
  it('wraps arrow-key navigation across all three tabs', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [],
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };
    mount('prs');
    await flush();

    const press = (id: string, key: string) =>
      act(async () => {
        document
          .getElementById(id)
          ?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });

    // ArrowRight on the last tab wraps to the first.
    // （訳）最後のタブで ArrowRight を押すと最初のタブへ折り返す。
    await press('git-dialog-tab-prs', 'ArrowRight');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // ArrowLeft on the first tab wraps to the last.
    // （訳）最初のタブで ArrowLeft を押すと最後のタブへ折り返す。
    await press('git-dialog-tab-diff', 'ArrowLeft');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // Home/End jump to the ends of the three-tab list.
    // （訳）Home/End で 3 タブの一覧の先頭／末尾へジャンプする。
    await press('git-dialog-tab-prs', 'Home');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    await press('git-dialog-tab-diff', 'End');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  // 【補足】Commit タブで「Commit and Push」を押すと、workspaceGitCommit(メッセージ, {all:true}, gitCwd, sessionId)
  // と workspaceGitPush({setUpstream:true}, gitCwd, sessionId) が順に呼ばれ、worktree 用の
  // gitCwd/sessionId が両方に渡ることを検証する。
  it('passes gitCwd to commit and push SDK calls in the commit view', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({
      sha: 'abc1234',
      subject: 'test commit',
    });
    workspaceGitPush.mockResolvedValue({
      success: true,
      output: '',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            gitCwd="/worktrees/wt"
            sessionId="session-worktree"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    expect(textarea).toBeTruthy();

    // Set the commit message via React's onChange.
    // （訳）React の onChange を経由してコミットメッセージを設定する。
    // 【補足】プロトタイプの value セッターを直接呼ぶのは、textarea.value = ... だと React が
    // 変更を検知しないため（React は値の変化を内部のトラッカーで比較している）。
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: test commit');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Click "Commit & Push".
    // （訳）「Commit & Push」ボタンをクリックする。
    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitPushBtn = Array.from(buttons).find((b) =>
      b.textContent?.includes('Commit and Push'),
    );
    expect(commitPushBtn).toBeTruthy();

    await act(async () => {
      commitPushBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalledWith(
      'fix: test commit',
      { all: true },
      '/worktrees/wt',
      'session-worktree',
    );
    expect(workspaceGitPush).toHaveBeenCalledWith(
      { setUpstream: true },
      '/worktrees/wt',
      'session-worktree',
    );
  });

  // 【補足】PR タブ表示中に機能フラグが消えた（デーモン再接続で capabilities が undefined に
  // 戻った）場合、PR タブが消えて diff タブに戻り、ARIA の紐付けも壊れないことを検証する。
  it('clamps to the diff view when the capability is withdrawn mid-session', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitHubPullRequests.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      pullRequests: [],
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };
    mount('prs');
    await flush();
    expect(
      document
        .getElementById('git-dialog-tab-prs')
        ?.getAttribute('aria-selected'),
    ).toBe('true');

    // A daemon reconnect resets capabilities to undefined; the PR tab must
    // disappear and the dialog must fall back to a rendered, selected tab
    // with intact ARIA wiring.
    // （訳）デーモンに再接続すると capabilities は undefined にリセットされる。PR タブは消え、
    // ダイアログは描画済みで選択状態のタブへ、ARIA の紐付けを保ったまま戻らなければならない。
    mockState.capabilities = undefined;
    rerender('prs');
    await flush();

    expect(document.getElementById('git-dialog-tab-prs')).toBeNull();
    expect(
      document
        .getElementById('git-dialog-tab-diff')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      document
        .getElementById('git-dialog-panel')
        ?.getAttribute('aria-labelledby'),
    ).toBe('git-dialog-tab-diff');
  });

  // 【補足】Commit タブ（右端の特別なタブ）から ArrowLeft で通常タブ（ここでは log）へ
  // 移動できる（キー入力が握りつぶされない）ことを検証する。
  it('lets arrow keys leave the commit tab back to the regular tabs', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const commitTab = document.getElementById('git-dialog-tab-commit');
    expect(commitTab).toBeTruthy();

    // Commit is the rightmost tab; ArrowLeft moves to the last regular tab
    // (log, since the PR tab is absent without the capability) instead of
    // being swallowed.
    // （訳）Commit は一番右のタブである。ArrowLeft はキー入力を握りつぶさずに、最後の通常タブ
    // （機能フラグが無く PR タブが無いので log）へ移動する。
    await act(async () => {
      commitTab?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    await flush();

    expect(
      document
        .getElementById('git-dialog-tab-commit')
        ?.getAttribute('aria-selected'),
    ).toBe('false');
    expect(
      document
        .getElementById('git-dialog-tab-log')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
  });

  // 【補足】Commit タブの PR 作成フォームで、ベースブランチ一覧（workspaceGitBranches）の
  // 取得が失敗したとき、「読み込み中」のまま固まらずにエラーと Retry ボタンを出し、
  // Retry で再取得に成功すれば一覧が表示されることを検証する。
  // mockRejectedValueOnce で 1 回目だけ失敗させている。
  it('offers a retry when the PR base-branch list fails to load', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitBranches.mockRejectedValueOnce(new Error('boom'));
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Open the PR form so the base-branch dropdown fetches (and fails).
    // （訳）PR フォームを開き、ベースブランチのドロップダウンに取得させる（そして失敗させる）。
    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    // Open the base-branch dropdown: it must show an error + retry, not a
    // permanent "Loading…".
    // （訳）ベースブランチのドロップダウンを開く: 永遠に「Loading…」ではなく、エラーと再試行を表示しなければならない。
    const branchTrigger = document.body.querySelector(
      'button[aria-label="Base branch"]',
    );
    expect(branchTrigger).toBeTruthy();
    await act(async () => {
      (branchTrigger as HTMLButtonElement).click();
    });
    await flush();

    expect(document.body.textContent).toContain('Failed to load branches');
    const retryBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Retry'),
    );
    expect(retryBtn).toBeTruthy();

    // Retry succeeds and renders the fetched branches.
    // （訳）再試行は成功し、取得したブランチを描画する。
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    expect(document.body.textContent).not.toContain('Failed to load branches');
    expect(workspaceGitBranches).toHaveBeenCalledTimes(2);
  });

  // 【補足】「Commit」ボタン単体ではコミットだけ行い、プッシュはしないことを検証する。
  // ボタン検索では、テキストに Push を含むボタンとタブ（role="tab" の「Commit」タブ）を除外している。
  it('commits without pushing when only the Commit button is clicked', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGitCommit.mockResolvedValue({
      sha: 'abc1234',
      subject: 'test commit',
    });
    workspaceGitPush.mockResolvedValue({ success: true, output: '' });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    expect(textarea).toBeTruthy();

    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: commit only');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitBtn = Array.from(buttons).find(
      (b) =>
        b.textContent?.includes('Commit') &&
        !b.textContent?.includes('Push') &&
        b.getAttribute('role') !== 'tab',
    );
    expect(commitBtn).toBeTruthy();
    expect((commitBtn as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      commitBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalledWith(
      'fix: commit only',
      { all: true },
      undefined,
      undefined,
    );
    expect(workspaceGitPush).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Committed abc1234');
  });

  // 【補足】コミットは成功したがプッシュが失敗した場合、「コミット済み（SHA def5678）」と
  // 「プッシュ失敗の理由」の両方を表示する（コミット成功を失敗扱いで隠さない）ことを検証する。
  it('reports commit-success-push-failed when the push rejects', async () => {
    workspaceGitCommit.mockResolvedValue({
      sha: 'def5678',
      subject: 'test commit',
    });
    workspaceGitPush.mockRejectedValue(new Error('network unreachable'));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const textarea = document.body.querySelector(
      '[data-web-shell-dialog] textarea',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(textarea, 'fix: will fail push');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const buttons = document.body.querySelectorAll(
      '[data-web-shell-dialog] button',
    );
    const commitPushBtn = Array.from(buttons).find((b) =>
      b.textContent?.includes('Commit and Push'),
    );
    expect(commitPushBtn).toBeTruthy();

    await act(async () => {
      commitPushBtn!.click();
    });
    await flush();

    expect(workspaceGitCommit).toHaveBeenCalled();
    expect(workspaceGitPush).toHaveBeenCalled();
    expect(document.body.textContent).toContain('def5678');
    expect(document.body.textContent).toContain('network unreachable');
  });

  // 【補足】PR 作成の正常系: 「Create Pull Request」でフォームを開き、タイトルを入力して
  // 送信すると workspaceGitHubCreatePullRequest({title, body, base}, gitCwd, sessionId) が呼ばれ、
  // 作成された PR 番号（#99）が表示されることを検証する。
  // ベースブランチはデフォルトブランチ 'origin/main' からリモート名を除いた 'main' になる。
  it('creates a pull request via the SDK', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      filesCount: 0,
      linesAdded: 0,
      linesRemoved: 0,
      files: [],
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    // Open the PR form.
    // （訳）PR フォームを開く。
    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    // Fill in the PR title.
    // （訳）PR のタイトルを入力する。
    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    expect(titleInput).toBeTruthy();
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    // Submit the PR.
    // （訳）PR を送信する。
    // 【補足】送信ボタンは「Create」を含み「Pull Request」を含まないボタンとして探す
    // （フォームを開く「Create Pull Request」ボタンと区別するため）。
    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(workspaceGitHubCreatePullRequest).toHaveBeenCalledWith(
      {
        title: 'feat: add new feature',
        body: undefined,
        base: 'main',
      },
      undefined,
      undefined,
    );
    expect(document.body.textContent).toContain('#99');
  });

  // 【補足】sessionId を渡して PR を作成すると、updateSessionMetadata で PR 情報
  // （番号・URL・state: 'open'）をそのセッションのメタデータに紐付けることを検証する。
  // この紐付けにより、セッション一覧の PR 番号フィルター等で PR とセッションを関連付けられる。
  it('binds the created PR to the current session', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [],
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockResolvedValue({});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-1"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    expect(titleInput).toBeTruthy();
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-1', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
  });

  // 【補足】PR 作成後のセッション紐付けが失敗しても、PR 作成成功の表示は残し、
  // 失敗は console.warn の警告に留めることを検証する（vi.spyOn で console.warn を監視・抑制）。
  it('keeps the PR-creation success when the session binding fails', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [],
      linesAdded: 0,
      linesRemoved: 0,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockRejectedValue(new Error('daemon gone'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-1"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: add new feature');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    await flush();
    // Let the rejected binding promise settle.
    // （訳）reject された紐付けの Promise が確定するのを待つ。
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-1', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
    // The binding failure is a warning only — the created PR status stays.
    // （訳）紐付けの失敗は警告のみ — 作成済み PR の状態表示はそのまま残る。
    expect(document.body.textContent).toContain('#99');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  // 【補足】props の sessionId が死んでいる（デーモン再起動等）場合のリトライと紐付け先を検証する。
  // 手順:
  //   1. Commit タブを開くとコミットメッセージ生成のため btwSession('sess-stale') が呼ばれ失敗する。
  //   2. resolveSessionForWorkspace(cwd, force=true) で新しいセッション 'sess-fresh' を作り、
  //      btwSession を再試行して成功する。
  //   3. その後 PR を作成すると、紐付け先は古い ID ではなく 'sess-fresh' になる
  //      （解決済みの ID を ref で再描画をまたいで保持しているため）。
  it('binds the PR to the freshly resolved session after a stale-id retry', async () => {
    workspaceGitDiff.mockResolvedValue({
      files: [{ path: 'a.ts', added: 3, removed: 1, isBinary: false }],
      linesAdded: 3,
      linesRemoved: 1,
      hiddenCount: 0,
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/x', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 99,
      url: 'https://github.com/o/r/pull/99',
    });
    updateSessionMetadata.mockResolvedValue({});
    // The prop session is dead (daemon restarted); the dialog's side query
    // force-creates a fresh one and the ref must keep it across re-renders
    // until doCreatePr binds the PR.
    //
    // 日本語
    // props のセッションは死んでいる（デーモンが再起動した）。ダイアログのサイドクエリが
    // 新しいセッションを強制作成し、doCreatePr が PR を紐付けるまで、ref はそれを
    // 再描画をまたいで保持しなければならない。
    btwSession
      .mockRejectedValueOnce(new Error('no session'))
      .mockResolvedValue({ answer: 'feat: change a' });
    // The resolver's list path returns the dead id (generation's first
    // btwSession fails on it); the force-create path returns the fresh id.
    // （訳）リゾルバーの一覧経由の経路は死んだ ID を返し（生成処理の最初の btwSession はそれで失敗する）、
    // 強制作成の経路（force=true）は新しい ID を返す。
    const resolveSessionForWorkspace = vi
      .fn()
      .mockImplementation((_cwd: string, force?: boolean) =>
        Promise.resolve(force ? 'sess-fresh' : 'sess-stale'),
      );
    mockState.capabilities = { features: ['workspace_github_prs'] };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <GitDialog
            workspaceCwd="/repo"
            initialView="commit"
            sessionId="sess-stale"
            resolveSessionForWorkspace={resolveSessionForWorkspace}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    await flush();

    // Commit-message generation ran through the retry: first call on the
    // stale id failed, the retry hit the fresh id.
    // （訳）コミットメッセージ生成はリトライを経由して実行された: 古い ID での最初の呼び出しは
    // 失敗し、再試行は新しい ID に当たった。
    expect(btwSession).toHaveBeenCalledTimes(2);
    expect(btwSession.mock.calls[0]?.[0]).toBe('sess-stale');
    expect(btwSession.mock.calls[1]?.[0]).toBe('sess-fresh');

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    expect(createPrBtn).toBeTruthy();
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector(
      '[data-web-shell-dialog] input',
    );
    await act(async () => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      nativeSetter?.call(titleInput, 'feat: change a');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    expect(submitBtn).toBeTruthy();
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    expect(updateSessionMetadata).toHaveBeenCalledWith('sess-fresh', {
      pr: {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
        state: 'open',
      },
    });
  });

  // 【補足】AutofixPrContext がある状態で PR を作成すると、直後に「Autofix」ボタンが出て、
  // クリックでダイアログを閉じ（onClose）、`/autofix-pr <URL>` プロンプトで新しいセッションを
  // 開始する（startInNewSession）ことを検証する。
  it('offers an autofix button right after creating a PR and closes the dialog on click', async () => {
    workspaceGitDiff.mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      isGitRepo: true,
      files: [],
    });
    workspaceGit.mockResolvedValue({ branch: 'feat/autofix', detached: false });
    workspaceGitHubDefaultBranch.mockResolvedValue({ branch: 'origin/main' });
    workspaceGitBranches.mockResolvedValue({
      local: [{ name: 'main' }],
      remote: [{ name: 'origin/main' }],
    });
    workspaceGitHubCreatePullRequest.mockResolvedValue({
      number: 108,
      url: 'https://github.com/o/r/pull/108',
    });
    updateSessionMetadata.mockResolvedValue({});
    mockState.capabilities = { features: ['workspace_github_prs'] };

    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: new Map(),
      lists: new Map(),
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={autofixCtx}>
            <GitDialog
              workspaceCwd="/repo"
              initialView="commit"
              onClose={onClose}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    const createPrBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find((b) => b.textContent?.includes('Create Pull Request'));
    await act(async () => {
      createPrBtn!.click();
    });
    await flush();

    const titleInput = document.body.querySelector<HTMLInputElement>(
      '[data-web-shell-dialog] input',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(titleInput, 'feat: new PR');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flush();

    const submitBtn = Array.from(
      document.body.querySelectorAll('[data-web-shell-dialog] button'),
    ).find(
      (b) =>
        b.textContent?.includes('Create') &&
        !b.textContent?.includes('Pull Request'),
    );
    await act(async () => {
      submitBtn!.click();
    });
    await flush();

    const autofixBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="autofix-pr-action"]',
    );
    expect(autofixBtn?.textContent).toBe('Autofix');
    await act(async () => {
      autofixBtn!.click();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledOnce();
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/108',
      workspaceCwd: '/repo',
      sessionTitle: 'Autofix PR #108',
    });
  });
});
