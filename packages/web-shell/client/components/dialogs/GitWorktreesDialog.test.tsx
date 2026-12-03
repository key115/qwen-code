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

// 【補足】このファイルの役割: GitWorktreesDialog.tsx の GitWorktreesContent（GitDialog.tsx の「ワークツリー」タブの中身）のテスト。
// GitWorktreesContent はデーモン経由で `git worktree list` 相当の一覧・各ワークツリーの状態（変更数）・
// そこで動いているセッションを表示し、2 段階（確認 → 削除、拒否されたら「それでも削除」で force）でワークツリーを削除する。
// ここでは SDK の workspace クライアント（workspaceByCwd(cwd) が返す API 群）をモックし、主に次を検証する:
//   - 一覧・バッジ・遅延取得される状態・セッションの紐付け、渡された workspaceCwd へのスコープ
//   - 削除できる/できない行（main・現在のワークスペース）、stale（prunable）エントリーの扱い
//   - 確認パネル、拒否コード（BLOCKING_CODES）と force 再試行、応答待ち中の競合（行移動・ワークスペース切替）
//   - 削除後もディレクトリが残った場合の通知（worktree-notice）

// 【補足】act() 前提の環境であることを React に伝える。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted で、vi.mock のファクトリ（巻き上げられる）から参照できるモックを作る。
// workspaceClient.workspaceByCwd(cwd) は呼ばれた cwd を workspaceByCwdCalls に記録してから API 群を返す
// （カンマ演算子 `(a, b)` で「記録してから返す」を 1 式で書いている）。どの cwd に問い合わせたかの検証に使う。
const {
  workspaceGitWorktrees,
  workspaceGitWorktreeStatus,
  workspaceGitRemoveWorktree,
  listWorkspaceSessions,
  workspaceClient,
  workspaceByCwdCalls,
} = vi.hoisted(() => {
  const workspaceGitWorktrees = vi.fn();
  const workspaceGitWorktreeStatus = vi.fn();
  const workspaceGitRemoveWorktree = vi.fn();
  const listWorkspaceSessions = vi.fn();
  const workspaceByCwdCalls: string[] = [];
  const workspaceClient = {
    workspaceByCwd: (cwd: string) => (
      workspaceByCwdCalls.push(cwd),
      {
        workspaceGitWorktrees,
        workspaceGitWorktreeStatus,
        workspaceGitRemoveWorktree,
        listWorkspaceSessions,
      }
    ),
  };
  return {
    workspaceByCwdCalls,
    workspaceGitWorktrees,
    workspaceGitWorktreeStatus,
    workspaceGitRemoveWorktree,
    listWorkspaceSessions,
    workspaceClient,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client: workspaceClient }),
}));

// 【補足】モック適用後に読み込むため動的 import を使う。
const { GitWorktreesContent } = await import('./GitWorktreesDialog');

let container: HTMLDivElement;
let root: Root;

// 【補足】workspaceCwd="/repo" 固定で GitWorktreesContent を描画するヘルパー。
function mount(
  props: {
    onOpenSession?: (sessionId: string) => void;
    onNewWorktreeSession?: () => void;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitWorktreesContent workspaceCwd="/repo" {...props} />
      </I18nProvider>,
    );
  });
}

// 【補足】setTimeout(0) で 1 回分マクロタスクを進め、保留中の Promise 解決と state 更新を反映させる。
// 一覧取得 → 状態取得のように段階的に非同期処理が続くため、テストでは flush を複数回呼ぶことがある。
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】表示テキストまたは aria-label が一致するボタンを探す（アイコンのみのボタンにも対応）。
function button(label: string): HTMLButtonElement {
  const match = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent === label || b.getAttribute('aria-label') === label,
  );
  if (!match) throw new Error(`no button "${label}"`);
  return match;
}

// 【補足】デーモンのエラー応答を模した Error を作る。GitWorktreesDialog.tsx は error.body（code など）を読んで拒否理由を判定する。
function rejection(body: Record<string, unknown>): Error {
  return Object.assign(new Error('request failed'), { body });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  workspaceByCwdCalls.length = 0;
  vi.resetAllMocks();
});

// 【補足】テスト用のワークツリー 3 種:
//   MAIN    = メインのワークツリー（isMain）かつ現在のワークスペース（isWorkspace）。削除不可。
//   FEATURE = .qwen/worktrees/ 配下に作られたリンクワークツリー（slug 付き）。削除可能。
//   STALE   = ディレクトリが消えて prunable（git の管理情報だけが残っている）なエントリー。detached HEAD。
const MAIN = {
  path: '/repo',
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
  isWorkspace: true,
};
const FEATURE = {
  path: '/repo/.qwen/worktrees/swift-fox',
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
  isWorkspace: false,
  slug: 'swift-fox',
};
const STALE = {
  path: '/tmp/vanished',
  head: 'c'.repeat(40),
  branch: null,
  detached: true,
  bare: false,
  prunable: 'gitdir file points to non-existent location',
  isMain: false,
  isWorkspace: false,
};

// 【補足】workspaceGitWorktrees() の応答（v1 形式）を作る。available=false は Git が使えないワークスペースを表す。
// `1 as const` はリテラル型 1 として扱わせる指定（number に広がらない）。
function listPayload(worktrees: unknown[], available = true) {
  return { v: 1 as const, workspaceCwd: '/repo', available, worktrees };
}

// 【補足】workspaceGitWorktreeStatus(path) の応答を作る。既定はすべて 0（クリーン）で、overrides で変更数などを指定する。
function status(path: string, overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    path,
    available: true,
    branch: 'x',
    detached: false,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    ahead: 0,
    behind: 0,
    ...overrides,
  };
}

describe('GitWorktreesContent', () => {
  // 【補足】一覧の基本表示を検証する: 3 行が並び、main/this workspace/slug/ブランチ/stale/detached HEAD のバッジや文言が出る。
  // 状態（変更数）は生きているディレクトリだけ遅延取得され、FEATURE は unstaged 2 + untracked 1 = 「3 change(s)」。
  // セッションは worktree 情報を持つものだけが該当行に紐付き、クリックで onOpenSession が呼ばれる。
  it('lists worktrees with badges, lazy status, and their sessions', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, FEATURE, STALE]),
    );
    listWorkspaceSessions.mockResolvedValue([
      {
        sessionId: 's1',
        workspaceCwd: '/repo',
        displayName: 'Refactor parser',
        clientCount: 1,
        hasActivePrompt: false,
        worktree: { slug: 'swift-fox', path: FEATURE.path, branch: 'x' },
      },
      {
        sessionId: 's2',
        workspaceCwd: '/repo',
        displayName: 'Plain session',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ]);
    workspaceGitWorktreeStatus.mockImplementation((path: string) =>
      Promise.resolve(
        status(
          path,
          path === FEATURE.path ? { unstaged: 2, untracked: 1 } : {},
        ),
      ),
    );
    const onOpenSession = vi.fn();
    mount({ onOpenSession });
    await flush();
    await flush();

    const rows = document.body.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    expect(rows).toHaveLength(3);
    const text = document.body.textContent ?? '';
    expect(text).toContain('main');
    expect(text).toContain('this workspace');
    expect(text).toContain('swift-fox');
    expect(text).toContain('qwen/swift-fox');
    expect(text).toContain('stale');
    expect(text).toContain('detached HEAD');
    // Status is fetched for live directories only, never for the stale one.
    // 状態は実在するディレクトリについてのみ取得し、stale なものについては決して取得しない。
    expect(workspaceGitWorktreeStatus).toHaveBeenCalledTimes(2);
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalledWith(STALE.path);
    expect(rows[0].textContent).toContain('clean');
    expect(rows[1].textContent).toContain('3 change(s)');
    // A stale row has no state of its own, so it shows none — not a spinner
    // that never resolves, since nothing will ever fetch it.
    // stale な行は自身の状態を持たないので何も表示しない。誰も取得しに行かないのだから、終わらないスピナーを出すべきではない。
    expect(
      rows[0].querySelector('[data-testid="worktree-status"]'),
    ).not.toBeNull();
    expect(rows[2].querySelector('[data-testid="worktree-status"]')).toBeNull();
    // Sessions attach to their worktree and open on click.
    // セッションは自分のワークツリーの行に紐付き、クリックで開く（worktree 情報の無いセッションは表示しない）。
    expect(rows[1].textContent).toContain('Refactor parser');
    expect(text).not.toContain('Plain session');
    await act(async () => {
      button('Refactor parser').click();
    });
    expect(onOpenSession).toHaveBeenCalledWith('s1');
  });

  // 【補足】一覧取得・状態取得・削除のすべてで、渡された workspaceCwd のクライアントが使われることを検証する。
  it('asks the daemon about the workspace it was given', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // List, status and remove all have to be scoped to the prop; a component
    // that reached a default workspace would look identical here otherwise.
    // 一覧・状態・削除のすべてが props の workspaceCwd にスコープされていなければならない。
    // そうでないと、既定のワークスペースに問い合わせるコンポーネントでも、ここでは見た目が同じになってしまう。
    // 【補足】workspaceByCwd が 3 回以上呼ばれ、その引数がすべて '/repo' だったことを Set で確認している。
    expect(workspaceByCwdCalls.length).toBeGreaterThan(2);
    expect(new Set(workspaceByCwdCalls)).toEqual(new Set(['/repo']));
  });

  it('offers removal for a linked worktree that is not the current one', async () => {
    // `isMain` is the sole protection here: an entry that is neither the
    // workspace nor bare must still be removable, or the guard could be
    // widened to anything and stay green.
    // ここでの保護は `isMain` だけである: 現在のワークスペースでも bare でもないエントリーは削除可能でなければならない。
    // そうでないと、削除不可の判定を何にでも広げてしまってもテストが通り続けてしまう。
    // 【補足】isWorkspace=false の MAIN は削除不可、FEATURE だけが削除ボタンを持つことを検証する。
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([
        { ...MAIN, isWorkspace: false },
        { ...FEATURE, isWorkspace: false },
      ]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    const labels = Array.from(
      document.body.querySelectorAll('button[aria-label^="Remove worktree"]'),
    ).map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Remove worktree swift-fox']);
  });

  // 【補足】状態取得が失敗（reject）した行には「status unavailable」を表示することを検証する。
  it('shows a status error when the lazy probe rejects', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockRejectedValue(new Error('git exploded'));
    mount();
    await flush();
    await flush();

    // The probe is per row and allowed to fail on its own; the row says so
    // rather than spinning for ever.
    // 状態の問い合わせは行ごとで、単独で失敗してよい。その場合、行は永遠にスピナーを回すのではなく失敗したことを示す。
    const rows = document.body.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    expect(rows[1].textContent).toContain('status unavailable');
  });

  // 【補足】main ワークツリーと現在のワークスペース（isWorkspace=true）には削除ボタンを出さず、
  // stale エントリー（ラベルはパスのベース名 'vanished'）にだけ出すことを検証する。
  it('never offers removal for the main worktree or the current workspace', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, { ...FEATURE, isWorkspace: true }, STALE]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();
    const removeButtons = Array.from(
      document.body.querySelectorAll('button[aria-label^="Remove worktree"]'),
    );
    expect(removeButtons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Remove worktree vanished',
    ]);
  });

  // 【補足】stale エントリーの確認文は「ディレクトリが削除される」ではなく「git の管理情報だけが消え、残っているファイルはそのまま」
  // と正しく説明することを検証する（実際には prune 相当でファイルは消えないため）。
  it('tells the truth about a stale entry: the bookkeeping goes, not the files', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, STALE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree vanished').click();
    });

    expect(document.body.textContent).toContain(
      'Whatever is left in its directory stays; the bookkeeping git keeps for it does not.',
    );
    expect(document.body.textContent).not.toContain(
      'Its directory is deleted from disk',
    );
  });

  // 【補足】削除の 2 段階フローを検証する: ゴミ箱ボタンでは確認パネルを開くだけで API は呼ばない → Cancel で閉じる →
  // 再度開いて Remove で force=false の削除を呼び、一覧を再取得（2 回目は MAIN のみ）して行が消える。
  // mockResolvedValueOnce は呼び出し 1 回ごとに異なる値を返す設定。
  it('confirms before removing, then refreshes the list', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    expect(workspaceGitRemoveWorktree).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Remove this worktree?');

    await act(async () => {
      button('Cancel').click();
    });
    expect(document.body.textContent).not.toContain('Remove this worktree?');

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenCalledWith(FEATURE.path, {
      force: false,
    });
    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain('swift-fox');
    // git deleted the directory, so there is nothing left to warn about.
    // git がディレクトリを削除したので、警告すべきことは何も残っていない（通知は出ない）。
    expect(
      document.body.querySelector('[data-testid="worktree-notice"]'),
    ).toBeNull();
  });

  // 【補足】削除応答に directoryRemains: true が含まれる（git の管理からは外れたがディレクトリが残った）場合、
  // 行とは別の通知領域にその旨を表示することを検証する。
  it('says so when the directory outlives the removal', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
      directoryRemains: true,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The confirmation promised the directory would go and git kept it, so
    // the row vanishing on its own would be the misleading part. The message
    // outlives that row, which is why it is not rendered inside it.
    // 確認文では「ディレクトリは削除される」と約束したのに git はそれを残した。そのため行が黙って消えるだけでは誤解を招く。
    // このメッセージは行が消えた後も残る必要があり、だから行の内側ではなく外側に描画している。
    const notice = document.body.querySelector(
      '[data-testid="worktree-notice"]',
    );
    expect(notice?.textContent).toBe(
      'Git no longer tracks swift-fox, but its directory is still on disk.',
    );
    // The row disappearing is silent; this message is what a screen reader
    // has to announce in its place.
    // 行の消失は音もなく起こる。代わりにスクリーンリーダーが読み上げるべきなのがこのメッセージである（role="status"）。
    expect(notice?.getAttribute('role')).toBe('status');
    expect(
      document.body.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(1);
  });

  // 【補足】「ディレクトリが残った」通知は、次の削除がきれいに完了したら消えることを検証する（古い通知を残さない）。
  it('drops the kept-directory notice when the next removal is clean', async () => {
    const other = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
    };
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE, other]))
      .mockResolvedValueOnce(listPayload([MAIN, other]))
      .mockResolvedValueOnce(listPayload([MAIN]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockResolvedValueOnce({
        removed: true,
        path: FEATURE.path,
        directoryRemains: true,
      })
      .mockResolvedValueOnce({ removed: true, path: other.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    expect(document.body.textContent).toContain('still on disk');

    await act(async () => {
      button('Remove worktree bold-owl').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // git deleted this one, so the standing message is about neither the
    // worktree on screen nor the one just removed.
    // 今回は git がディレクトリを削除したので、残っていた通知は画面上のワークツリーにも、今削除したものにも当てはまらない。
    expect(
      document.body.querySelector('[data-testid="worktree-notice"]'),
    ).toBeNull();
  });

  // 【補足】非同期レースの検証: FEATURE の 1 回目の状態取得を保留したまま、別行の削除で一覧が再取得され、2 回目の取得で
  // 「5 change(s)」が表示される。その後に古い 1 回目（clean）が遅れて届いても、新しい状態を上書きしないことを確認する。
  it('never overwrites a fresh status with a slow probe from before', async () => {
    const other = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
    };
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([FEATURE, other]))
      .mockResolvedValueOnce(listPayload([FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    let releaseStale: (() => void) | undefined;
    let featureProbes = 0;
    workspaceGitWorktreeStatus.mockImplementation((probed: string) => {
      if (probed !== FEATURE.path) return Promise.resolve(status(probed));
      featureProbes += 1;
      // The tab's first read of this worktree never lands until the test
      // lets it, and by then the refresh has already answered.
      // タブがこのワークツリーを最初に読んだ結果は、テストが許可するまで届かない。届く頃には再取得の方が既に応答している。
      if (featureProbes === 1) {
        return new Promise((resolve) => {
          releaseStale = () => resolve(status(probed));
        });
      }
      return Promise.resolve(status(probed, { unstaged: 5 }));
    });
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: other.path,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree bold-owl').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    await flush();
    expect(document.body.textContent).toContain('5 change(s)');

    await act(async () => {
      releaseStale?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The reply to a question this tab stopped asking says "clean" about a
    // worktree that is not, and it arrives last. It is dropped, not applied.
    // タブがもう尋ねるのをやめた問いへの応答は、実際にはクリーンでないワークツリーを「clean」と言い、しかも最後に届く。
    // それは反映せずに破棄される。
    expect(featureProbes).toBe(2);
    expect(document.body.textContent).toContain('5 change(s)');
    expect(document.body.textContent).not.toContain('clean');
  });

  // 【補足】bare リポジトリの行では状態を取得せず、状態セルも出さない（bare バッジは出す）ことを検証する。
  it('asks for no state, and shows none, for a bare repository', async () => {
    const bare = { ...MAIN, bare: true, branch: null, head: '' };
    workspaceGitWorktrees.mockResolvedValue(listPayload([bare, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status(FEATURE.path));
    mount();
    await flush();
    await flush();

    const rows = document.body.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    // A bare repository has no working tree at all, so a status cell there
    // could only ever be a spinner nothing will resolve.
    // bare リポジトリには作業ツリーが一切無いので、そこに状態セルを置いても、誰も解決しないスピナーにしかならない。
    expect(rows[0].textContent).toContain('bare');
    expect(rows[0].querySelector('[data-testid="worktree-status"]')).toBeNull();
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalledWith(bare.path);
    expect(
      rows[1].querySelector('[data-testid="worktree-status"]'),
    ).not.toBeNull();
  });

  it('shows a lock git recorded without a reason', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, { ...FEATURE, locked: '' }]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    // git writes a bare `locked` line when no reason was given, so the
    // reason is the empty string and presence is the whole signal.
    // 理由が指定されなかったとき git は単独の `locked` 行を書くので、理由は空文字列になり、存在そのものが唯一の手がかりになる。
    // 【補足】locked: '' は falsy だが、「ロックされていない」と誤判定せず locked バッジを出すことを検証する
    // （`if (locked)` ではなく `locked !== undefined` のような判定が必要）。
    const rows = document.body.querySelectorAll(
      '[data-testid="git-worktree-row"]',
    );
    expect(rows[1].textContent).toContain('locked');
  });

  // 【補足】一覧取得そのものが失敗したら「Failed to load worktrees」を表示することを検証する。
  it('reports a listing that never arrived', async () => {
    workspaceGitWorktrees.mockRejectedValue(new Error('daemon unreachable'));
    listWorkspaceSessions.mockResolvedValue([]);
    mount();
    await flush();

    expect(document.body.textContent).toContain('Failed to load worktrees');
  });

  it('re-reads working-tree state on a refresh instead of reusing it', async () => {
    const other = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
    };
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE, other]))
      .mockResolvedValueOnce(listPayload([MAIN, other]));
    listWorkspaceSessions.mockResolvedValue([]);
    // `bold-owl` is clean when the tab opens and dirty by the time the
    // removal of its sibling refreshes the list.
    // `bold-owl` はタブを開いた時点ではクリーンで、兄弟ワークツリーの削除で一覧が再取得される頃には変更ありになっている。
    // 【補足】再取得時に状態をキャッシュから使い回さず、取り直すことを検証する。
    workspaceGitWorktreeStatus.mockImplementation((path: string) =>
      Promise.resolve(status(path)),
    );
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();
    await flush();
    expect(document.body.textContent).toContain('clean');
    const firstPass = workspaceGitWorktreeStatus.mock.calls.length;

    workspaceGitWorktreeStatus.mockImplementation((path: string) =>
      Promise.resolve(status(path, { unstaged: 2 })),
    );
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    await flush();

    // The surviving worktree is asked again rather than kept from the first
    // pass, so its badge shows what it became.
    // 残ったワークツリーは最初の結果を保持するのではなく改めて問い合わせるので、バッジは変化後の状態を示す。
    expect(workspaceGitWorktreeStatus.mock.calls.length).toBeGreaterThan(
      firstPass,
    );
    expect(workspaceGitWorktreeStatus).toHaveBeenLastCalledWith(other.path);
    expect(document.body.textContent).toContain('2 change(s)');
  });

  // 【補足】未コミット変更あり（worktree_dirty）で拒否されたら件数付きの理由を表示し、「Remove anyway」を押したときに
  // 初めて force: true で再リクエストすることを検証する（1 回目は force: false、2 回目は force: true）。
  it('surfaces a dirty refusal and only forces after a second confirmation', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
      )
      .mockResolvedValueOnce({ removed: true, path: FEATURE.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    expect(document.body.textContent).toContain(
      '4 uncommitted change(s) would be discarded.',
    );
    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenNthCalledWith(
      1,
      FEATURE.path,
      { force: false },
    );
    expect(workspaceGitRemoveWorktree).toHaveBeenNthCalledWith(
      2,
      FEATURE.path,
      { force: true },
    );
  });

  // 【補足】ロック中（worktree_locked）の拒否では、ロック理由を表示し、「Remove anyway」で force 削除できることを検証する。
  it('names a lock and offers to remove past it', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, { ...FEATURE, locked: 'held by a build' }]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({
          code: 'worktree_locked',
          error: 'The worktree is locked',
          reason: 'held by a build',
        }),
      )
      .mockResolvedValueOnce({ removed: true, path: FEATURE.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    expect(document.body.textContent).toContain(
      'This worktree is locked: held by a build',
    );
    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenNthCalledWith(
      2,
      FEATURE.path,
      { force: true },
    );
  });

  it("repeats git's own refusal and still offers to force past it", async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({
          code: 'worktree_remove_refused',
          error: 'git refused to remove this worktree',
          detail:
            'fatal: working trees containing submodules cannot be moved or removed',
        }),
      )
      .mockResolvedValueOnce({ removed: true, path: FEATURE.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // git's sentence says more than any wording here could, and the button
    // beside it is the override git's own message names.
    // git 自身の文章は、ここでどんな言い回しを用意するよりも多くを語る。その横のボタンは、git のメッセージ自体が示す上書き手段（force）である。
    // 【補足】worktree_remove_refused（git 自身の拒否）の detail をそのまま表示し、force で再試行できることを検証する。
    expect(document.body.textContent).toContain(
      'working trees containing submodules cannot be moved or removed',
    );
    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();

    expect(workspaceGitRemoveWorktree).toHaveBeenNthCalledWith(
      2,
      FEATURE.path,
      { force: true },
    );
  });

  it('names the uncommitted work a lock would otherwise hide', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, { ...FEATURE, locked: 'in review' }]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_locked',
        error: 'The worktree is locked',
        reason: 'in review',
        changes: 2,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The lock is what the daemon refused on, but the same click discards
    // the uncommitted work, and that is the part that does not come back.
    // デーモンが拒否した理由はロックだが、同じクリックで未コミットの作業も破棄される。そして取り戻せないのはそちらの方である。
    // 【補足】拒否理由（ロック）に加え、force で失われる未コミット変更の件数も併記することを検証する。
    const text = document.body.textContent ?? '';
    expect(text).toContain('This worktree is locked: in review');
    expect(text).toContain('2 uncommitted change(s) would be discarded.');
  });

  it('still says something when a refusal arrives with no words', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    // git can die with nothing on either stream, which leaves the daemon no
    // sentence to forward.
    // git は stdout にも stderr にも何も出さずに終了することがあり、その場合デーモンには転送すべき文章が無い。
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_remove_refused',
        error: 'git refused to remove this worktree',
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Empty text beside a live "Remove anyway" button is the failure here.
    // 押せる「Remove anyway」ボタンの横が空文字になることが、ここで防ぎたい失敗である（既定の文言を出す）。
    expect(document.body.textContent).toContain(
      'Git refused to remove this worktree.',
    );
    expect(button('Remove anyway')).toBeTruthy();
  });

  it('reports sessions, not changes, when a refusal carries both', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 2,
        changes: 5,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Both counts ride on this refusal, so picking one by field order puts
    // the change count where the session count belongs.
    // この拒否には両方の件数が載っているので、フィールドの順序でどちらか一方を選ぶと、セッション数の場所に変更数を表示してしまう。
    // 【補足】worktree_in_use ではセッション数（2）と変更数（5）をそれぞれ正しい文言で表示することを検証する。
    const text = document.body.textContent ?? '';
    expect(text).toContain('2 running session(s) would lose their checkout.');
    expect(text).toContain('5 uncommitted change(s) would be discarded.');
  });

  // 【補足】作業場所を特定できなかったセッション（sessionsUnknown）を「このワークツリーで動いている」と断定しないことを検証する。
  // 前半: 特定できたセッションが 0 の場合、「場所を読めなかった」文言を理由として 1 回だけ表示し、「チェックアウトを失う」とは言わない。
  // 後半: 特定できたセッション（1）と不明なもの（2）がある場合は、それぞれ別の行で表示する。
  it('does not call sessions it could not place running here', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValueOnce(
      rejection({
        code: 'worktree_in_use',
        error: 'Could not tell whether a running session is in this worktree',
        sessions: 0,
        sessionsUnknown: 1,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const unknownLine = (count: number) =>
      `Could not read where ${count} running session(s) are working.`;
    let text = document.body.textContent ?? '';
    // Once: as the reason, not again as one more thing the click takes.
    // 1 回だけ: 拒否の理由として表示し、「このクリックで失われるもの」としてもう一度は表示しない。
    expect(text.split(unknownLine(1)).length - 1).toBe(1);
    expect(text).not.toContain('running session(s) would lose their checkout');
    expect(button('Remove anyway')).toBeTruthy();

    // Beside sessions it did place, the ones it could not are their own line.
    // 場所を特定できたセッションと並べるときは、特定できなかったセッションは独立した行として表示する。
    workspaceGitRemoveWorktree.mockRejectedValueOnce(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 1,
        sessionsUnknown: 2,
      }),
    );
    await act(async () => {
      button('Cancel').click();
    });
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    text = document.body.textContent ?? '';
    expect(text).toContain('1 running session(s) would lose their checkout.');
    expect(text.split(unknownLine(2)).length - 1).toBe(1);
  });

  it('says the uncommitted work could not be counted, beside the refusal', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 1,
        statusUnknown: true,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Not knowing what would be discarded is its own warning, and the same
    // click discards it either way.
    // 何が破棄されるか分からないこと自体が独立した警告であり、いずれにせよ同じクリックでそれは破棄される。
    // 【補足】statusUnknown: true（変更有無を確認できなかった）の場合に専用の警告文を出すことを検証する。
    const text = document.body.textContent ?? '';
    expect(text).toContain('1 running session(s) would lose their checkout.');
    expect(text).toContain(
      'The working tree could not be checked for uncommitted changes, and any there would be discarded.',
    );
  });

  // 【補足】1 つの拒否に複数の損失（実行中セッション・未コミット変更・未完了の rebase・未マージのコミット）が含まれる場合、
  // それぞれを個別の文で表示することを検証する（コミットハッシュは先頭 7 桁に短縮）。
  it('names each kind of loss the one confirmation would cause', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 1,
        changes: 2,
        operation: 'rebase',
        unmergedHead: 'abcdef1234567890',
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('1 running session(s) would lose their checkout.');
    expect(text).toContain('2 uncommitted change(s) would be discarded.');
    expect(text).toContain('An unfinished rebase would be lost.');
    expect(text).toContain('abcdef1');
  });

  // 【補足】submodules: true（ネストしたリポジトリがある）場合、force でそれも一緒に消えることを説明する文を出すことを検証する。
  it('describes a nested repository that a force would take too', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 3,
        submodules: true,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('3 running session(s) would lose their checkout.');
    expect(text).toContain('keeps a repository of its own');
  });

  it('names a nested repository once, and still offers the force', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({
          code: 'worktree_nested_repository',
          error: 'A nested repository would be deleted with this worktree',
          submodules: true,
        }),
      )
      .mockResolvedValueOnce({ removed: true, path: FEATURE.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Once: the refusal is about the nested repository, so the sentence is
    // the refusal's own and not also one of the things it lists besides.
    // 1 回だけ: 拒否の理由がネストしたリポジトリそのものなので、その文は拒否自身の文であり、併記する損失一覧にも重ねて載せない。
    const sentence = 'keeps a repository of its own';
    const text = document.body.textContent ?? '';
    expect(text.split(sentence).length - 1).toBe(1);
    // The daemon made this refusal before git was asked, and forcing is what
    // it is for. Without a second click the worktree cannot be removed from
    // this tab at all.
    // この拒否はデーモンが git に問い合わせる前に出したもので、force はまさにそのためにある。
    // 2 回目のクリックが無ければ、このタブからはそのワークツリーを一切削除できなくなる。
    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();
    expect(workspaceGitRemoveWorktree).toHaveBeenLastCalledWith(FEATURE.path, {
      force: true,
    });
  });

  it('says a refusal out loud when the refresh takes its row away', async () => {
    // Every failure re-reads the list, and the row a refusal belongs to can
    // be gone by the time the answer lands — the daemon's last resort for a
    // stale entry clears registrations before it can discover this one
    // survived. The panel it would have opened in goes with the row.
    // 失敗のたびに一覧を読み直すので、応答が届く頃には拒否の対象だった行が消えていることがある。stale なエントリーに対する
    // デーモンの最終手段は、このエントリーが生き残ったと分かる前に登録情報を消してしまう。拒否を表示するはずのパネルも行と一緒に消える。
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValue(listPayload([MAIN]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_in_use',
        error: 'Sessions are still running in this worktree',
        sessions: 2,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    // The row is gone, so the panel that would have carried the refusal —
    // and its "Remove anyway" — is gone with it.
    // 行が消えたので、拒否を載せるはずだったパネル（とその「Remove anyway」）も一緒に消えている。
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(text).not.toContain('Remove anyway');
    // A destructive action was declined and there is nowhere left to say so
    // in place, so it is said here instead of nowhere — and with what the
    // daemon gave as the reason, not just that something was refused.
    // 破壊的な操作が拒否されたのに、その場で伝える場所がもう無い。だから何も言わないのではなく、ここ（一覧上部の通知）で伝える。
    // しかも「何かが拒否された」だけでなく、デーモンが示した理由も添えて。
    expect(text).toContain(
      'Removing swift-fox was refused while you were looking elsewhere: 2 running session(s) would lose their checkout.',
    );
  });

  // 【補足】拒否コード自体の文（未完了の操作・未マージのコミット）が、併記する損失一覧で重複して表示されないことを、
  // 2 つのコードについてループで検証する。[code, 出現回数] を toEqual で比べ、失敗時にどのコードか分かるようにしている。
  // テスト名の "\u2019" は右シングルクォート（’）の Unicode エスケープ（文字列リテラル内なので実行時は ’ になる）。
  it('never repeats a refusal\u2019s own sentence in the list beside it', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();
    for (const [code, extra, sentence] of [
      [
        'worktree_operation_in_progress',
        { operation: 'rebase' },
        'An unfinished rebase would be lost.',
      ],
      [
        'worktree_unmerged_commits',
        { unmergedHead: 'abcdef1234567890' },
        'abcdef1',
      ],
    ] as const) {
      workspaceGitRemoveWorktree.mockRejectedValue(
        rejection({ code, error: 'refused', ...extra }),
      );
      await act(async () => {
        button('Remove worktree swift-fox').click();
      });
      await act(async () => {
        button('Remove').click();
      });
      await flush();

      const text = document.body.textContent ?? '';
      expect([code, text.split(sentence).length - 1]).toEqual([code, 1]);
      await act(async () => {
        button('Cancel').click();
      });
    }
  });

  // 【補足】拒否された行がフィルターで隠れた場合も、拒否理由を一覧上部の通知で伝えることを検証する。
  it('reports a refusal whose row the filter has hidden', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Filter the row away: the panel holding the refusal goes with it.
    // フィルターで行を隠す: 拒否を表示しているパネルも行と一緒に消える。
    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'bold-owl');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Nowhere to open a panel, so no panel opens — and the notice above the
    // list carries the refusal's own reason rather than a bare "something
    // was refused".
    // パネルを開く場所が無いのでパネルは開かない。一覧の上の通知が、単なる「何かが拒否された」ではなく拒否自身の理由を伝える。
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain(
      'was refused while you were looking elsewhere: 4 uncommitted change(s) would be discarded.',
    );
  });

  // 【補足】フィルター入力中に確認パネル付きの行が再表示されても、フォーカスを検索ボックスから奪わないことを検証する。
  it('leaves the keyboard in the filter box when a row comes back', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    const type = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // Filtering the row away unmounts it while the confirmation lives on in
    // the parent, so clearing the filter mounts it again with the panel
    // already open.
    // フィルターで行を隠すと行はアンマウントされるが、確認状態は親コンポーネントに残っている。
    // そのためフィルターを解除すると、パネルが開いた状態で行が再びマウントされる。
    input.focus();
    await type('nothing-matches-this');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    await type('swift');

    // The user is still typing. Focusing the panel on the way back would
    // take the keyboard out from under them mid-word.
    // ユーザーはまだ入力中である。行が戻ってきたときにパネルへフォーカスを移すと、単語の途中でキーボード入力を奪ってしまう。
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('lets the workspace it left behind clear nothing here', async () => {
    // Two workspaces of one repository list the same worktree paths, so an
    // answer arriving after a switch is about a path this workspace may also
    // have in flight. Clearing the in-flight mark on that basis re-arms the
    // row for a removal that is still running.
    // 同じリポジトリの 2 つのワークスペースは同じワークツリーのパスを列挙するので、切り替え後に届いた応答は、このワークスペースでも
    // 処理中かもしれないパスについてのものである。それを根拠に「処理中」の印を消すと、まだ実行中の削除に対して行の削除ボタンが再び押せるようになる。
    // 【補足】settle には各削除リクエストの解決関数を順に積み、任意のタイミングで個別に解決できるようにしている。
    const settle: Array<() => void> = [];
    const OWL = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
      branch: 'qwen/bold-owl',
    };
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE, OWL]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle.push(() => resolve({ removed: true, path: FEATURE.path }));
        }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });

    // Switch repositories and start the same path removing again, then put
    // the confirmation away so the row's own button is what is on screen.
    // リポジトリを切り替えて同じパスの削除をもう一度開始し、その後確認パネルをどかして、行自身のボタンが画面に出る状態にする。
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/other" />
        </I18nProvider>,
      );
    });
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    // Move the confirmation to another row — cancelling is not offered while
    // a removal is in flight — so swift-fox's own button is what is on
    // screen, and it is there only while nothing of its is running.
    // 確認パネルを別の行へ移す（削除の処理中はキャンセルが提供されないため）。こうすると swift-fox 自身のボタンが画面に出るはずだが、
    // それが表示されるのは swift-fox について何も実行中でない間だけである。
    await act(async () => {
      button('Remove worktree bold-owl').click();
    });
    expect(settle).toHaveLength(2);
    expect(() => button('Remove worktree swift-fox')).toThrow();

    // The first workspace's answer lands here.
    // 最初のワークスペースへの応答がここに届く。
    await act(async () => {
      settle[0]();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Still running here, so still no second way to start it.
    // こちらではまだ実行中なので、もう一度開始する手段は依然として無い（ボタンが見つからず button() が例外を投げる）。
    expect(() => button('Remove worktree swift-fox')).toThrow();
  });

  it('names the workspace that lives in a worktree it will not remove', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_is_workspace',
        error: 'A registered workspace lives here and cannot be removed',
        workspaceCwd: `${FEATURE.path}/nested/reports`,
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The blocking workspace can be rooted below the worktree, and then its
    // name is the only thing that tells the user what to go and remove.
    // 削除を阻んでいるワークスペースはワークツリーより下の階層をルートにしていることがあり、その場合はワークスペース名だけが、
    // ユーザーが何を先に削除すべきかを伝える手がかりになる。
    // 【補足】worktree_is_workspace の拒否では、workspaceCwd のベース名（reports）を表示することを検証する。
    const text = document.body.textContent ?? '';
    expect(text).toContain('The workspace reports lives in this worktree');
    // Nothing forcing can do about it, so no second click is offered.
    // force してもどうにもならないので、2 回目のクリック（Remove anyway）は提供しない。
    expect(text).not.toContain('Remove anyway');
  });

  it('never lands an older request\u2019s answer in a newer one\u2019s panel', async () => {
    // A -> B -> A leaves the workspace the same; only the request can tell
    // the answer to the first removal from the answer to the second.
    // A → B → A と切り替えるとワークスペースは元と同じになる。1 回目の削除への応答と 2 回目の削除への応答を区別できるのは、
    // リクエスト（の識別）だけである。
    const answers: Array<(value: unknown) => void> = [];
    const refusals: Array<(value: unknown) => void> = [];
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push(resolve);
          refusals.push(reject);
        }),
    );
    const show = async (cwd: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <GitWorktreesContent workspaceCwd={cwd} />
          </I18nProvider>,
        );
      });
      await flush();
    };
    mount();
    await flush();
    const confirm = async () => {
      await act(async () => {
        button('Remove worktree swift-fox').click();
      });
      await act(async () => {
        button('Remove').click();
      });
    };
    await confirm();
    await show('/other');
    await show('/repo');
    await confirm();
    expect(answers).toHaveLength(2);

    // The first request's refusal arrives while the second is still out.
    // 2 回目のリクエストがまだ返っていない間に、1 回目のリクエストの拒否が届く。
    // 【補足】古いリクエストの拒否（7 件の変更）を新しいリクエストのパネルに表示しないことを検証する。
    await act(async () => {
      refusals[0](
        rejection({ code: 'worktree_dirty', error: 'dirty', changes: 7 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('7 uncommitted change(s)');
    expect(text).not.toContain('Remove anyway');
    // Still waiting on the request that is actually outstanding.
    // 実際に未完了のリクエストを引き続き待っている（「Removing」表示のまま）。
    expect(text).toContain('Removing');
  });

  it('still takes in a success that lands after a trip away and back', async () => {
    // A -> B -> A: the request is no longer the latest in any sense that
    // owns a panel, but the removal it reports happened in this repository.
    // A → B → A: このリクエストはもはやパネルを持つ「最新」のリクエストではないが、それが報告する削除はこのリポジトリで起きたことである。
    // 【補足】そのため成功応答は（パネルには出さなくても）行の削除と「ディレクトリが残った」通知には反映されることを検証する。
    let answer: ((value: unknown) => void) | undefined;
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN]))
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      // The refresh the success asks for never lands.
      // 成功を受けて要求される再取得は決して届かない（永遠に解決しない Promise）。
      .mockReturnValue(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const show = async (cwd: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <GitWorktreesContent workspaceCwd={cwd} />
          </I18nProvider>,
        );
      });
      await flush();
    };
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await show('/other');
    await show('/repo');
    expect(document.body.textContent).toContain('swift-fox');

    await act(async () => {
      answer?.({ removed: true, path: FEATURE.path, directoryRemains: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The row git let go of is not left with a live trash button, and the
    // directory it left behind is still announced.
    // git が手放した行に押せるゴミ箱ボタンは残らず、残ったディレクトリについての通知も出る。
    expect(() => button('Remove worktree swift-fox')).toThrow();
    expect(document.body.textContent).toContain('still on disk');
  });

  it('lets an older success clear a newer refusal about the same worktree', async () => {
    // The first removal is still deleting a large checkout; a second one,
    // sent after a trip away and back, is refused over what the first left
    // half-deleted. Then the first one finishes: the worktree is gone, and
    // a refusal still on screen about it would be telling the user the
    // opposite of what happened.
    // 1 回目の削除はまだ大きなチェックアウトを削除中で、行き来した後に送った 2 回目は、1 回目が半分削除した状態を理由に拒否される。
    // その後 1 回目が完了する: ワークツリーは消えたので、それについての拒否が画面に残っていると、実際とは逆のことをユーザーに伝えてしまう。
    const answers: Array<{
      resolve: (value: unknown) => void;
      reject: (value: unknown) => void;
    }> = [];
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN]))
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockReturnValue(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          answers.push({ resolve, reject });
        }),
    );
    const show = async (cwd: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <GitWorktreesContent workspaceCwd={cwd} />
          </I18nProvider>,
        );
      });
      await flush();
    };
    mount();
    await flush();
    const confirm = async () => {
      await act(async () => {
        button('Remove worktree swift-fox').click();
      });
      await act(async () => {
        button('Remove').click();
      });
    };
    await confirm();
    await show('/other');
    await show('/repo');
    await confirm();
    await act(async () => {
      answers[1].reject(
        rejection({ code: 'worktree_dirty', error: 'dirty', changes: 7 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain('7 uncommitted change(s)');

    await act(async () => {
      answers[0].resolve({ removed: true, path: FEATURE.path });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('7 uncommitted change(s)');
    expect(text).not.toContain('refused');
    expect(() => button('Remove worktree swift-fox')).toThrow();
  });

  // 【補足】別リポジトリ（切り替え前のワークスペース）での削除成功が、同じパスを持つ現在のワークスペースの表示に影響しないことを検証する。
  it('lets a success from another repository change nothing here', async () => {
    let answer: ((value: unknown) => void) | undefined;
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    // Another workspace, listing a worktree at the same path.
    // 同じパスのワークツリーを列挙する別のワークスペースに切り替える。
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/other" />
        </I18nProvider>,
      );
    });
    await flush();

    await act(async () => {
      answer?.({ removed: true, path: FEATURE.path, directoryRemains: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The removal happened in the repository left behind; nothing here is
    // about it — not the row, not a notice.
    // 削除は切り替え前のリポジトリで起きたことであり、ここにあるものは何もそれとは関係ない — 行も通知も変わらない。
    expect(() => button('Remove worktree swift-fox')).not.toThrow();
    expect(document.body.textContent).not.toContain('still on disk');
  });

  it('says nothing about staleness when no refusal is keeping the list', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockRejectedValue(new Error('listing unavailable'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The refresh after a success failed: the placeholder says so, and a
    // "may be out of date" line over a list that is not shown would be
    // noise about rows nobody can see.
    // 成功後の再取得が失敗した: プレースホルダーがそれを伝える。表示されていない一覧に「古い可能性があります」と出しても、
    // 誰にも見えない行についての雑音にしかならない。
    const text = document.body.textContent ?? '';
    expect(text).toContain('Failed to load worktrees');
    expect(text).not.toContain('may be out of date');
  });

  it('shows a worktree made again at a removed path once the list says so', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      // By the time the refresh reads it, the path has a worktree again.
      // 再取得が読む頃には、そのパスに再びワークツリーが作られている。
      .mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    await flush();

    // Hidden only until a list read after the removal arrives; after that
    // the list is the truth, and it has the path.
    // 行を隠すのは削除後に読んだ一覧が届くまでの間だけ。届いた後は一覧が真実であり、そこにはそのパスがある。
    expect(() => button('Remove worktree swift-fox')).not.toThrow();
  });

  // 【補足】onSubtitleChange（GitDialog.tsx のサブタイトルに件数を出すためのコールバック）が、
  // 削除済みで画面から消えた行を数えず、表示中の行数（2 → 1）を報告することを検証する。counts.at(-1) は最後の要素。
  it('counts only the rows still on screen', async () => {
    const counts: Array<string | undefined> = [];
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockReturnValue(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent
            workspaceCwd="/repo"
            onSubtitleChange={(subtitle) => counts.push(subtitle)}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(counts.at(-1)).toContain('2');

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    expect(counts.at(-1)).toContain('1');
  });

  it('takes a removed row off screen before the refresh lands', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      // The refresh after the removal never lands.
      // 削除後の再取得は決して届かない。
      .mockReturnValue(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // git has let go of it; a row left here carries a live trash button
    // for a worktree that no longer exists.
    // git はもうそれを手放した。ここに行が残ると、もう存在しないワークツリーに対して押せるゴミ箱ボタンが残ってしまう。
    // 【補足】再取得を待たずに、削除成功の時点で行を画面から消すことを検証する。
    expect(() => button('Remove worktree swift-fox')).toThrow();
    expect(document.body.textContent).not.toContain('swift-fox');
  });

  it('takes "already gone" as done, not as a refusal', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      // Whatever the refresh would say, the row goes now.
      // 再取得が何と言おうと、行は今すぐ消える。
      .mockReturnValue(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({
        code: 'worktree_not_found',
        error: 'No worktree of this repository has that path',
      }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Something else removed it first, which is the outcome asked for.
    // 他の何かが先に削除しただけで、それは求めていた結果そのものである。
    // 【補足】worktree_not_found は拒否として表示せず、削除完了として扱うことを検証する。
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('refused');
    expect(text).not.toContain('No worktree of this repository has that path');
    expect(() => button('Remove worktree swift-fox')).toThrow();
  });

  it('never shows an empty failure as no failure at all', async () => {
    // git can die with nothing on either stream, and the daemon then has no
    // sentence to forward. The panel must still read as a failure — not as
    // the first click's confirmation with its button gone.
    // git は stdout にも stderr にも何も出さずに終了することがあり、その場合デーモンには転送すべき文章が無い。
    // それでもパネルは失敗として読めなければならない — ボタンだけが消えた最初のクリック時の確認表示に見えてはいけない。
    // 【補足】error/message が空や空白だけでも「Failed to remove the worktree」を出すことを検証する。
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ error: '', message: '   ' }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('Failed to remove the worktree');
    expect(text).not.toContain('Remove this worktree?');
  });

  // 【補足】ネストしたリポジトリの有無を確認できなかった（submodulesUnknown）場合の文言を検証する。
  // 1 回目: それ自体が拒否理由（worktree_nested_repository）のとき、「確認できなかった」文を 1 回だけ出し、「ある」とは断定しない。
  // 2 回目: 別の拒否（worktree_dirty）に併記される場合も同様に扱う。
  it('says when it could not check for a nested repository', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({
          code: 'worktree_nested_repository',
          error: 'could not be checked',
          submodulesUnknown: true,
        }),
      )
      .mockRejectedValueOnce(
        rejection({
          code: 'worktree_dirty',
          error: 'dirty',
          changes: 2,
          submodulesUnknown: true,
        }),
      );
    mount();
    await flush();
    const sentence = 'could not be checked. If one does';

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    // Its own refusal: said once, never as "there is one".
    // それ自身が拒否理由の場合: 1 回だけ述べ、「ネストしたリポジトリがある」とは決して言わない。
    let text = document.body.textContent ?? '';
    expect(text.split(sentence).length - 1).toBe(1);
    expect(text).not.toContain('keeps a repository of its own, and removing');
    expect(() => button('Remove anyway')).not.toThrow();

    await act(async () => {
      button('Cancel').click();
    });
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    // Beside another refusal, as one more thing the second click takes.
    // 別の拒否と並ぶ場合は、2 回目のクリックで失われるものの 1 つとして（やはり 1 回だけ）述べる。
    text = document.body.textContent ?? '';
    expect(text).toContain('2 uncommitted change(s)');
    expect(text.split(sentence).length - 1).toBe(1);
  });

  // 【補足】フォーカス管理の検証: ユーザーが検索ボックスに入力中に拒否応答が届いても、フォーカスを検索ボックスから動かさないこと。
  it('leaves the keyboard alone when a refusal lands while the user types', async () => {
    let refuse: ((value: unknown) => void) | undefined;
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
    );
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });

    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    const type = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    input.focus();
    await type('nothing-matches-this');
    await type('swift');
    expect(document.activeElement).toBe(input);

    // The refusal is new, and it changes the panel — but the keyboard is
    // where the user put it, not somewhere it fell to.
    // 拒否は新しい情報でパネルの内容も変わる — しかしキーボードフォーカスはユーザーが置いた場所にあり、どこかへ落ちたわけではない。
    await act(async () => {
      refuse?.(
        rejection({ code: 'worktree_dirty', error: 'dirty', changes: 1 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain('1 uncommitted change(s)');
    expect(document.activeElement).toBe(input);
  });

  it('moves the keyboard off the danger button when the answer is a refusal', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    let refuse: ((value: unknown) => void) | undefined;
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
    );
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    const remove = button('Remove');
    remove.focus();
    await act(async () => {
      remove.click();
    });

    await act(async () => {
      refuse?.(
        rejection({ code: 'worktree_dirty', error: 'dirty', changes: 1 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The same button may now read "Remove anyway", and Enter on it would
    // discard work the user has only just been told about. The keyboard
    // goes to the panel's first button instead.
    // 同じボタンが今は「Remove anyway」と表示されているかもしれず、そこで Enter を押すと、知らされたばかりの作業を破棄してしまう。
    // そこでフォーカスはパネルの最初のボタン（Cancel）へ移す。
    // 【補足】破壊的操作の誤爆防止のためのフォーカス移動を検証している。
    const alert = document.body.querySelector('[role="alert"]');
    expect(document.activeElement).toBe(alert?.querySelector('button'));
    expect(document.activeElement?.textContent).toBe('Cancel');
  });

  it('says a list is stale even when the filter hides every row', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockRejectedValue(new Error('listing unavailable'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 3 }),
    );
    mount();
    await flush();
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'nothing-matches-this');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // "No worktrees match" is computed from rows that may be out of date,
    // and saying so is not up to whether any of them matched.
    // 「一致するワークツリーなし」は古い可能性のある行から計算されている。そのことを伝えるかどうかは、行が一致したかどうかとは関係ない。
    // 【補足】拒否後の再取得が失敗した場合、フィルターで全行が隠れていても「may be out of date」を出すことを検証する。
    expect(document.body.textContent).toContain('may be out of date');
  });

  it('says a list kept for a refusal is one it could not refresh', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockRejectedValue(new Error('listing unavailable'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 3 }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    // The refusal stays readable, and the rows around it are said to be
    // possibly out of date rather than passing for current.
    // 拒否内容は読める状態のまま残り、その周りの行は最新のふりをせず「古い可能性がある」と示される。
    // 【補足】拒否後の再取得に失敗した場合、拒否を表示し続けるために以前の一覧を保持する。その一覧が古い可能性を明示することを検証する。
    expect(text).toContain('3 uncommitted change(s)');
    expect(text).toContain('may be out of date');
  });

  it('says something useful when the daemon named no workspace', async () => {
    // An older daemon sends the code without the path; the sentence still
    // has to tell the user what is in the way and that forcing will not fix
    // it, rather than rendering a gap where the name would be.
    // 古いデーモンはパスを付けずにコードだけを送ってくる。その場合も、名前が入るはずの場所を空欄にして描画するのではなく、
    // 何が邪魔をしていて、force では解決しないことをユーザーに伝える文でなければならない。
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_is_workspace', error: 'refused' }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain(
      'A registered workspace lives in this worktree, so removing it would take the workspace too.',
    );
    expect(text).not.toContain('The workspace  lives');
    expect(text).not.toContain('Remove anyway');
  });

  it('keeps a refusal in its own row while that row is on screen', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // Said once, in the panel. The notice above the list is for a refusal
    // with no row to land in, and repeating it there would print the same
    // answer twice.
    // パネル内で 1 回だけ述べる。一覧上部の通知は、表示先の行が無い拒否のためのものであり、そこでも繰り返すと同じ応答を 2 回表示することになる。
    const text = document.body.textContent ?? '';
    expect(text).toContain('4 uncommitted change(s) would be discarded.');
    expect(text).not.toContain('was refused while you were looking elsewhere');
  });

  it('keeps the keyboard inside the panel when its buttons change', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ error: 'fatal: cannot remove' }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The panel is still open but its danger button is gone, so whatever the
    // keyboard was on has been unmounted underneath it.
    // パネルはまだ開いているが危険ボタンは消えた。つまりキーボードフォーカスがあった要素は足元でアンマウントされている。
    // 【補足】コード無しの失敗（force できない）でボタンが消えても、フォーカスがパネル（role="alert"）内に留まることを検証する。
    expect(() => button('Remove')).toThrow();
    expect(() => button('Remove anyway')).toThrow();
    const confirm = document.body.querySelector('[role="alert"]');
    expect(confirm?.contains(document.activeElement)).toBe(true);
  });

  it('moves the keyboard into the confirmation it replaced the button with', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });

    // The trash button is unmounted by the panel that replaces it, so
    // without this the keyboard lands back on the dialog container.
    // ゴミ箱ボタンはそれを置き換えるパネルによってアンマウントされるので、この処理が無いとフォーカスはダイアログのコンテナに戻ってしまう。
    const confirm = document.body.querySelector('[role="alert"]');
    expect(confirm?.contains(document.activeElement)).toBe(true);
  });

  it('offers no new worktree session where git is unavailable', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([], false));
    listWorkspaceSessions.mockResolvedValue([]);
    mount({ onNewWorktreeSession: vi.fn() });
    await flush();

    // The toolbar sits outside the placeholder, so the entry would otherwise
    // be offered beside "Git is not available for this workspace".
    // ツールバーはプレースホルダーの外側にあるので、何もしなければ「Git is not available for this workspace」の横に
    // 「新しいワークツリーセッション」の入口が出てしまう。
    // 【補足】available=false の応答では onNewWorktreeSession が渡されていてもボタンを出さないことを検証する。
    expect(document.body.textContent).toContain('Git is not available');
    expect(() => button('New worktree session…')).toThrow();
  });

  // 【補足】worktree_dirty の拒否で、変更数の文が（拒否理由と損失一覧で）2 回表示されないことを検証する。
  it('never says the same thing twice about a dirty refusal', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ code: 'worktree_dirty', error: 'dirty', changes: 4 }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    const sentence = '4 uncommitted change(s) would be discarded.';
    const text = document.body.textContent ?? '';
    expect(text.split(sentence).length - 1).toBe(1);
  });

  it('promises no branch for a worktree that has none', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([
        MAIN,
        { ...FEATURE, branch: null, detached: true, slug: undefined },
      ]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });

    const text = document.body.textContent ?? '';
    // What it must not do is promise a branch. Whether commits would be
    // lost is the daemon's answer, and it gives it on the click.
    // してはいけないのは、ブランチ（が残ること）を約束することだ。コミットが失われるかどうかはデーモンが答えることで、クリック時に返ってくる。
    // 【補足】ブランチの無い（detached）ワークツリーの確認文が「ブランチは残る」ではなく「残すブランチは無い」となることを検証する。
    // slug も無いので、削除ボタンのラベルはパスのベース名（swift-fox）になる。
    expect(text).toContain('there is no branch to keep');
    expect(text).not.toContain('the branch is kept');
  });

  it('never lands one row\u2019s refusal on another row\u2019s confirmation', async () => {
    const other = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
    };
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, FEATURE, other]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    let failFeature: (() => void) | undefined;
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failFeature = () =>
            reject(
              rejection({ code: 'worktree_dirty', error: 'dirty', changes: 9 }),
            );
        }),
    );
    mount();
    await flush();

    // Start removing swift-fox, then open bold-owl's confirmation.
    // swift-fox の削除を開始し、その後 bold-owl の確認パネルを開く。
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await act(async () => {
      button('Remove worktree bold-owl').click();
    });
    expect(document.body.textContent).toContain('Remove this worktree?');

    // swift-fox's own row must not re-arm while its request is outstanding,
    // or the same worktree can be removed twice over.
    // swift-fox 自身の行は、そのリクエストが未完了の間は削除ボタンを再表示してはいけない。さもないと同じワークツリーを 2 重に削除できてしまう。
    expect(() => button('Remove worktree swift-fox')).toThrow();

    await act(async () => {
      failFeature?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The refusal belongs to swift-fox. bold-owl's confirmation is what the
    // user is looking at, and a "Remove anyway" here would force the wrong
    // worktree.
    // この拒否は swift-fox のものだ。ユーザーが見ているのは bold-owl の確認パネルであり、ここに「Remove anyway」を出すと
    // 間違ったワークツリーを force 削除してしまう。
    const text = document.body.textContent ?? '';
    expect(text).toContain('Remove this worktree?');
    // Not in the panel the user is looking at, which belongs to bold-owl.
    // ユーザーが見ている（bold-owl の）パネルには表示しない。
    expect(
      document.body.querySelector('[role="alert"]')?.textContent ?? '',
    ).not.toContain('9 uncommitted change(s) would be discarded.');
    // But it is still a destructive action that was declined, so it is said
    // somewhere rather than dropped — with the reason, which is the whole
    // point of a refusal.
    // それでも拒否された破壊的操作であることに変わりはないので、捨てずにどこかで伝える — しかも理由付きで。理由こそが拒否の要点だからだ。
    expect(text).toContain(
      'was refused while you were looking elsewhere: 9 uncommitted change(s) would be discarded.',
    );
  });

  // 【補足】デーモンが作業ツリーの状態を読めなかった（worktree_status_unknown）場合も、警告文を出したうえで
  // 「Remove anyway」で force 削除という先へ進む手段を提供することを検証する。
  it('offers a way forward when the daemon could not read the state', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({ code: 'worktree_status_unknown', error: 'unreadable' }),
      )
      .mockResolvedValueOnce({ removed: true, path: FEATURE.path });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    expect(document.body.textContent).toContain(
      'The working tree could not be checked for uncommitted changes, and any there would be discarded.',
    );
    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();
    expect(workspaceGitRemoveWorktree).toHaveBeenLastCalledWith(FEATURE.path, {
      force: true,
    });
  });

  // 【補足】1 回目: 実行中セッションによる拒否（worktree_in_use）は件数付きで説明する。2 回目（force 後）: コード無しの git の失敗は
  // message をそのまま表示し、内部用のトークン（error）は表示しない。force できない失敗なので「Remove anyway」も出さない。
  it('explains a live-session refusal and shows other failures verbatim', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree
      .mockRejectedValueOnce(
        rejection({ code: 'worktree_in_use', error: 'busy', sessions: 2 }),
      )
      // A classified git failure: the token lands in `error`, git's sentence
      // in `message`. The token is not something to show a person.
      // 分類済みの git の失敗: トークンは `error` に、git の文章は `message` に入る。トークンは人に見せるものではない。
      .mockRejectedValueOnce(
        rejection({
          error: 'dirty_working_tree',
          message: 'fatal: locked worktree',
        }),
      );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    expect(document.body.textContent).toContain(
      '2 running session(s) would lose their checkout.',
    );

    await act(async () => {
      button('Remove anyway').click();
    });
    await flush();
    expect(document.body.textContent).toContain('fatal: locked worktree');
    expect(document.body.textContent).not.toContain('dirty_working_tree');
    expect(document.body.textContent).not.toContain('Remove anyway');
    // A refusal can still leave the repository changed, so both failures
    // re-read the list rather than leaving rows on screen that may be gone.
    // 拒否されてもリポジトリが変化していることがあるので、どちらの失敗の後も一覧を読み直す（もう存在しないかもしれない行を残さない）。
    // 【補足】初回 + 失敗 2 回 = 一覧取得は計 3 回。
    expect(workspaceGitWorktrees).toHaveBeenCalledTimes(3);
  });

  // 【補足】検索ボックスでパス・ブランチ・slug のいずれでも絞り込めること、および「New worktree session…」ボタンで
  // onNewWorktreeSession（GitDialog.tsx 経由で新しいワークツリー付きセッションを作る【推測】）が呼ばれることを検証する。
  it('filters by path, branch, or slug and offers a new worktree session', async () => {
    workspaceGitWorktrees.mockResolvedValue(
      listPayload([MAIN, FEATURE, STALE]),
    );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    const onNewWorktreeSession = vi.fn();
    mount({ onNewWorktreeSession });
    await flush();

    const input = document.body.querySelector(
      'input[type="search"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(input, 'vanished');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      document.body.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(1);
    expect(document.body.textContent).toContain('/tmp/vanished');

    const type = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    // Branches are searchable too, not just paths and slugs.
    // パスや slug だけでなく、ブランチ名でも検索できる。
    await type('qwen/swift');
    expect(
      document.body.querySelectorAll('[data-testid="git-worktree-row"]'),
    ).toHaveLength(1);
    expect(document.body.textContent).toContain('swift-fox');

    await act(async () => {
      button('New worktree session…').click();
    });
    expect(onNewWorktreeSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】削除成功後の再取得が失敗したとき、未回答の確認パネル（別の行）を理由に古い一覧を保持し続けないことを検証する。
  // 古い一覧を残すと、既に削除されたワークツリーが押せる削除ボタン付きで表示されてしまう。
  it('never lets an unanswered confirmation hold a stale list', async () => {
    const other = {
      ...FEATURE,
      path: '/repo/.qwen/worktrees/bold-owl',
      slug: 'bold-owl',
    };
    let failRefresh: (() => void) | undefined;
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE, other]))
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failRefresh = () => reject(new Error('daemon unreachable'));
        }),
      );
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    // A confirmation opened on another row while the refresh is in flight.
    // 再取得の処理中に、別の行で確認パネルを開く。
    await act(async () => {
      button('Remove worktree bold-owl').click();
    });
    await act(async () => {
      failRefresh?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // That confirmation carries no explanation, so it is not something the
    // stale list is protecting — and the list still shows a worktree the
    // removal already took, with its button armed.
    // その確認パネルは説明（拒否理由）を持っていないので、古い一覧を保持してまで守るべきものではない —
    // しかも一覧には、削除で既に消えたワークツリーが押せるボタン付きで残ったままになる。
    expect(document.body.textContent).toContain('Failed to load worktrees');
    expect(document.body.textContent).not.toContain('swift-fox');
  });

  it('never leaves a removed worktree on screen when its refresh fails', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockRejectedValueOnce(new Error('daemon unreachable'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
    });
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The removal succeeded, so there is no explanation left to protect —
    // and the rows would otherwise still offer a worktree git no longer has,
    // with nothing on screen saying the list is stale.
    // 削除は成功したので、守るべき説明はもう残っていない — 古い一覧を残すと、git がもう持っていないワークツリーを行が提示し続け、
    // しかも一覧が古いことを示すものが画面に何も無い。
    // 【補足】そのため一覧の代わりに「Failed to load worktrees」を表示することを検証する。
    expect(document.body.textContent).toContain('Failed to load worktrees');
    expect(document.body.textContent).not.toContain('swift-fox');
  });

  it('keeps the refusal on screen when the refresh that follows it fails', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockRejectedValueOnce(new Error('listing unavailable'));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockRejectedValue(
      rejection({ error: 'fatal: cannot remove a locked working tree' }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();

    // The refresh a failed removal triggers can itself fail; the reason the
    // removal was refused is what the person is still reading.
    // 削除失敗に続く再取得自体も失敗することがある。ユーザーがまだ読んでいるのは削除が拒否された理由の方である。
    // 【補足】そのため再取得失敗時も一覧（と拒否パネル）を保持し、「Failed to load worktrees」で置き換えないことを検証する。
    expect(document.body.textContent).toContain(
      'fatal: cannot remove a locked working tree',
    );
    expect(document.body.textContent).not.toContain('Failed to load worktrees');
  });

  it('drops the previous repository’s rows and notice on a workspace change', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      .mockResolvedValueOnce(listPayload([MAIN]))
      // The second workspace's listing never lands, which is the window the
      // reset is about.
      // 2 つ目のワークスペースの一覧は決して届かない。その待ち時間こそ、このリセットが対象とする時間帯である。
      .mockReturnValueOnce(new Promise(() => {}));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    workspaceGitRemoveWorktree.mockResolvedValue({
      removed: true,
      path: FEATURE.path,
      directoryRemains: true,
    });
    mount();
    await flush();
    expect(document.body.textContent).toContain('swift-fox');

    // Leave a notice standing, so the reset below has something to clear.
    // 通知を 1 つ残しておき、後のリセットで消すものがある状態にする。
    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });
    await flush();
    expect(
      document.body.querySelector('[data-testid="worktree-notice"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/other" />
        </I18nProvider>,
      );
    });

    // Another workspace is another repository; its rows are not these, so
    // these go rather than linger under the new workspace.
    // 別のワークスペースは別のリポジトリであり、その行はこれらとは違う。だからこれらの行は新しいワークスペースの下に残らず消える
    // （新しい一覧が届くまでは「Loading worktrees」を表示する）。
    expect(document.body.textContent).not.toContain('swift-fox');
    expect(document.body.textContent).toContain('Loading worktrees');
    // The notice names a bare directory name, which means nothing in another
    // repository, and it outlives rows by design, so it needs its own reset.
    // 通知が示すのは単なるディレクトリ名で、別のリポジトリでは意味を持たない。しかも通知は設計上、行より長く残るので、独自のリセットが必要になる。
    expect(
      document.body.querySelector('[data-testid="worktree-notice"]'),
    ).toBeNull();
  });

  // 【補足】削除の処理中にワークスペースを切り替えた場合、旧リポジトリの処理中状態・拒否応答を新しいリポジトリの同じパスの行に
  // 持ち込まないことを検証する（削除ボタンは押せるまま、拒否文も通知も出さない）。
  it('never carries a removal in flight into another repository', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    let failIt: (() => void) | undefined;
    workspaceGitRemoveWorktree.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failIt = () =>
            reject(
              rejection({ code: 'worktree_dirty', error: 'dirty', changes: 7 }),
            );
        }),
    );
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    await act(async () => {
      button('Remove').click();
    });

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/other" />
        </I18nProvider>,
      );
    });
    await flush();

    // Still in flight, and this is the new repository's row: holding its
    // trash button down for a request about the old one would leave it with
    // no button and nothing said.
    // まだ処理中だが、これは新しいリポジトリの行である。古いリポジトリについてのリクエストのためにゴミ箱ボタンを押せなくすると、
    // この行はボタンも説明も無い状態になってしまう。
    expect(button('Remove worktree swift-fox')).toBeTruthy();

    await act(async () => {
      failIt?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Another repository's row can sit at the same path, and the answer to a
    // removal in the previous one says nothing about it.
    // 別のリポジトリの行が同じパスにあることはあり得るが、前のリポジトリでの削除への応答はその行について何も語らない。
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('7 uncommitted change(s) would be discarded.');
    expect(text).not.toContain('was refused while you were looking elsewhere');
    // And its trash button is not held down by a request from before.
    // そしてそのゴミ箱ボタンは、以前のリクエストによって押せなくされてもいない。
    expect(button('Remove worktree swift-fox')).toBeTruthy();
  });

  it('leaves a confirmation behind with the repository it was about', async () => {
    workspaceGitWorktrees
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]))
      // Another repository with a worktree checked out at the same path:
      // rows are matched to a pending removal by path, and two repositories
      // can spell one.
      // 同じパスにワークツリーをチェックアウトしている別のリポジトリ: 行と保留中の削除はパスで対応付けられ、
      // 2 つのリポジトリが同じパスを持つことはあり得る。
      .mockResolvedValueOnce(listPayload([MAIN, FEATURE]));
    listWorkspaceSessions.mockResolvedValue([]);
    workspaceGitWorktreeStatus.mockResolvedValue(status('/x'));
    mount();
    await flush();

    await act(async () => {
      button('Remove worktree swift-fox').click();
    });
    expect(document.body.textContent).toContain('Remove this worktree?');

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <GitWorktreesContent workspaceCwd="/other" />
        </I18nProvider>,
      );
    });
    await flush();

    // The user never answered this question about *this* repository.
    // ユーザーは「この」リポジトリについての確認には何も答えていない（だから確認パネルは切り替え後に持ち越さない）。
    expect(document.body.textContent).not.toContain('Remove this worktree?');
  });

  // 【補足】Git リポジトリでないワークスペース（available=false）では「Git is not available」を表示し、状態取得もしないことを検証する。
  it('shows the unavailable placeholder outside a git repository', async () => {
    workspaceGitWorktrees.mockResolvedValue(listPayload([], false));
    listWorkspaceSessions.mockResolvedValue([]);
    mount();
    await flush();
    expect(document.body.textContent).toContain('Git is not available');
    expect(workspaceGitWorktreeStatus).not.toHaveBeenCalled();
  });
});
