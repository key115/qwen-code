// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: デーモン（qwen serve）が過負荷で新規受付を止めている間（load-admission pause）の
// サイドバー挙動を検証するテスト。App.tsx が `overloadPaused` / `overloadDetail` / `onOverloadRefused` を
// WebShellSidebar.tsx に渡し、サイドバーは次のように振る舞う:
//   1. 警告帯（data-web-shell-overload-strip、「System overloaded — new tasks paused」）を表示
//      （title/aria-label に負荷の詳細を付ける）
//   2. すべての「New session」ボタンを disabled にし、ハンドラ側でも作成を拒否（二重の防御）
//   3. ワークスペースメニューから新規セッション/worktree 作成アクションを外し、git ブランチのポーリングも止める
//   4. 左端の細いナビゲーションレール（rail レイアウト）でも、折りたたみ/他ページ表示時に警告を 1 つだけ出す
// 過負荷中に新しいセッション作成要求を送るとデーモンをさらに圧迫するので、UI 側で入口を塞ぐのが目的。
//
// 【補足】capabilities: undefined で「拡張機能を広告しないデーモン」から始め、各テストで必要な機能を足す。
const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  workspaceActions,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;
// 【補足】useSessionCatalogController の戻り値を毎回同じオブジェクトにする（描画ごとに新しいオブジェクトを
// 返すと依存配列が変わり、エフェクトが再実行され続けるため）。
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

// 【補足】デーモン接続系フックをハーネスのモックに置き換える。useStreamingState は常に 'idle'
// （応答ストリーミング中ではない）を返す。mocks はアロー関数経由で遅延参照する（vi.mock の巻き上げ対策）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

// 【補足】セッションカタログのフック群。useSessionCatalogQuery はハーネスの「状態を持つ」モックで、
// workspace.client の listWorkspaceSessions を一度だけ自動読込する本物に近い振る舞いをする。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

// Capture the creation callbacks the sidebar hands to its recents sections
// so the handler guard can be driven directly: a disabled DOM button would
// dispatch nothing and make the assertion vacuous.
//
// 日本語
// サイドバーが「最近のセッション」セクション（RecentSessions / StandaloneRecents）へ渡す作成コールバックを
// 捕捉し、ハンドラ内のガードを直接呼び出して検証できるようにする。disabled な DOM ボタンはクリックしても
// イベントが発火しないため、ボタン経由ではアサーションが空振り（何も証明しない）になってしまう。
const capturedEntries = vi.hoisted(() => ({
  recent: undefined as
    | { onNewSession?: () => void; newSessionDisabled?: boolean }
    | undefined,
  standalone: undefined as
    | { onNewSession?: () => void; newSessionDisabled?: boolean }
    | undefined,
}));

// 【補足】2 つの「最近のセッション」コンポーネントを、props を記録して何も描画しない（null を返す）スタブにする。
vi.mock('./RecentSessions', () => ({
  RecentSessions: (props: {
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
  }) => {
    capturedEntries.recent = props;
    return null;
  },
}));

vi.mock('./StandaloneRecents', () => ({
  StandaloneRecents: (props: {
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
  }) => {
    capturedEntries.standalone = props;
    return null;
  },
}));

// 【補足】ワークスペース見出しまわり（WorkspaceMenu / WorkspaceSection）に渡された props を記録する入れ物。
// menu.actions に作成系アクションがあるか、section.gitBranchWanted（git ブランチ取得を要求するか）を検証する。
const capturedChrome = vi.hoisted(() => ({
  menu: undefined as { actions?: Record<string, unknown> } | undefined,
  section: undefined as { gitBranchWanted?: boolean } | undefined,
}));

vi.mock('./WorkspaceMenu', () => ({
  WorkspaceMenu: (props: { actions?: Record<string, unknown> }) => {
    capturedChrome.menu = props;
    return null;
  },
}));

vi.mock('./WorkspaceSection', async () => {
  const React = await import('react');
  return {
    WorkspaceSection: (props: {
      gitBranchWanted?: boolean;
      headerActions?: (
        visible: boolean,
        extras: Record<string, unknown>,
      ) => unknown;
    }) => {
      capturedChrome.section = props;
      // The workspace menu is rendered through the section's header-actions
      // render prop; pass a real gitBranch so worktree creation is eligible
      // and removing `!overloadPaused` makes the paused assertion fail.
      // ワークスペースメニューは、セクションの headerActions（レンダープロップ: 描画用の関数を props で渡す
      // React のパターン）経由で描画される。ここで実在の gitBranch を渡して worktree 作成が「本来なら可能」な
      // 状態にしておくことで、実装から `!overloadPaused` 条件を消すと一時停止時のアサーションが失敗するようにする。
      return React.createElement(
        React.Fragment,
        null,
        props.headerActions?.(true, {
          overview: undefined,
          gitBranch: 'main',
        }) as never,
      );
    },
    isAbsolutePath: (value: string) => value.startsWith('/'),
  };
});

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;
const onNewSession = vi.fn(() => false);
const onError = vi.fn();

// 【補足】過負荷関連の props（overloadPaused 等）やレイアウト（'rail' = 左端の細いナビ）を差し替えて描画する。
// language で英語/簡体字中国語の表示を切り替えられる。
function renderSidebar(
  props: {
    collapsed?: boolean;
    layout?: 'rail';
    activePage?: string;
    overloadPaused?: boolean;
    overloadDetail?: string;
    onOverloadRefused?: () => void;
    onNewWorktreeSession?: (cwd?: string) => void;
    onLoadStandaloneSession?: (id: string) => void;
    onStandaloneNotice?: (message: string) => void;
  } = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const sidebar = (
    <WebShellSidebar
      collapsed={false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenWorkflows={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={onNewSession}
      onLoadSession={loadSession}
      onError={onError}
      {...props}
    />
  );
  act(() => {
    root.render(<I18nProvider language={language}>{sidebar}</I18nProvider>);
  });
}

const strip = () =>
  container.querySelector<HTMLElement>('[data-web-shell-overload-strip]');
const newTaskButton = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

// 【補足】接続状態・機能フラグ・セッション一覧・各モックの呼び出し履歴・捕捉した props をすべて初期化する。
// 共有モックはファイル全体で 1 セットなので、ここでリセットしないと前のテストの設定が残る。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspaceActions.listSessionGroups.mockReset();
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: [],
  });
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  onNewSession.mockClear();
  onError.mockClear();
  capturedEntries.recent = undefined;
  capturedEntries.standalone = undefined;
  capturedChrome.section = undefined;
  capturedChrome.menu = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('WebShellSidebar overload strip', () => {
  // 【補足】一時停止中: 警告帯の文言、title（ツールチップ）に詳細、aria-label（読み上げ）に「文言: 詳細」、
  // New session ボタンが disabled でクリックしても onNewSession が呼ばれないこと。
  it('shows the strip and disables New task while paused', async () => {
    renderSidebar({
      overloadPaused: true,
      overloadDetail: 'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    });
    await flushSidebar();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.textContent).toBe('System overloaded — new tasks paused');
    expect(element!.getAttribute('title')).toBe(
      'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    );
    expect(element!.getAttribute('aria-label')).toBe(
      'System overloaded — new tasks paused: Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    );
    const button = newTaskButton('New session');
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);
    act(() => {
      button!.click();
    });
    expect(onNewSession).not.toHaveBeenCalled();
  });

  // 【補足】簡体字中国語ロケールで警告帯とボタンのラベルが翻訳されること（i18n の訳漏れ検出）。
  it('localizes the strip in zh-CN', async () => {
    renderSidebar({ overloadPaused: true }, 'zh-CN');
    await flushSidebar();
    expect(strip()!.textContent).toBe('系统过载 · 暂停新建');
    expect(newTaskButton('新建会话')!.disabled).toBe(true);
  });

  // 【補足】詳細が無ければ aria-label は文言のみ、title 属性は付けない（「文言: undefined」等にしない）。
  it('labels the strip without detail when none is provided', async () => {
    renderSidebar({ overloadPaused: true });
    await flushSidebar();
    expect(strip()!.getAttribute('aria-label')).toBe(
      'System overloaded — new tasks paused',
    );
    expect(strip()!.getAttribute('title')).toBeNull();
  });

  // 【補足】平常時の対照テスト: 警告帯なし、ボタン有効、クリックで onNewSession が 1 回呼ばれる。
  it('renders no strip and keeps New task enabled when not paused', async () => {
    renderSidebar();
    await flushSidebar();
    expect(strip()).toBeNull();
    const button = newTaskButton('New session');
    expect(button!.disabled).toBe(false);
    act(() => {
      button!.click();
    });
    await flushSidebar();
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】最近のセッション欄に渡した作成コールバックを直接呼んでも作成されず、
  // onError に過負荷メッセージ（Error と表示文の 2 引数）が渡されることを確認する（ハンドラ側のガード）。
  it('guards the recents creation callbacks and explains the pause', async () => {
    // Enable the recents sections so their creation callbacks are handed to
    // the (mocked) components and can be captured.
    // 「最近のセッション」欄を有効にして、作成コールバックが（モック化した）コンポーネントに渡り、
    // 捕捉できるようにする。
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
    } as typeof connection.capabilities;
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    renderSidebar({ overloadPaused: true });
    await flushSidebar();
    // Drive the callbacks directly: the DOM buttons are disabled, so a click
    // would dispatch nothing and prove nothing about the handler guard.
    // コールバックを直接呼ぶ。DOM ボタンは disabled なのでクリックしてもイベントが発火せず、
    // ハンドラのガードについて何も証明できないため。
    const entry = capturedEntries.recent ?? capturedEntries.standalone;
    expect(entry).toBeDefined();
    expect(entry!.newSessionDisabled).toBe(true);
    act(() => {
      entry!.onNewSession!();
    });
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'System overloaded — new tasks paused',
      }),
      'System overloaded — new tasks paused',
    );
  });

  // 【補足】ホストが onOverloadRefused を渡した場合は、onError ではなくそちらで通知する
  // （例: App 側で専用の警告トーストを出す）。作成アクションは呼ばれない。
  it('uses the overload warning callback without invoking a creation action', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
    } as typeof connection.capabilities;
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    const onOverloadRefused = vi.fn();
    renderSidebar({ overloadPaused: true, onOverloadRefused });
    await flushSidebar();
    const entry = capturedEntries.recent ?? capturedEntries.standalone;
    expect(entry).toBeDefined();
    expect(entry!.newSessionDisabled).toBe(true);

    act(() => {
      entry!.onNewSession!();
    });

    expect(onNewSession).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onOverloadRefused).toHaveBeenCalledOnce();
  });

  // 【補足】複数ワークスペース構成で一時停止中: ワークスペースメニューから newSession / newWorktreeSession が
  // 消え、すべての New session ボタンが disabled、git ブランチのポーリング要求（gitBranchWanted）も false。
  it('omits workspace-menu creation actions and the git poll while paused', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaces: [
        {
          id: 'ws-1',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-2',
          cwd: '/tmp/second',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof connection.capabilities;
    renderSidebar({ overloadPaused: true, onNewWorktreeSession: () => {} });
    await flushSidebar();
    expect(capturedChrome.section).toBeDefined();
    expect(capturedChrome.menu!.actions?.['newSession']).toBeUndefined();
    expect(
      capturedChrome.menu!.actions?.['newWorktreeSession'],
    ).toBeUndefined();
    // Every New-session button (nav button + per-workspace header button)
    // must be disabled, not only the first DOM match.
    // New session ボタン（ナビのボタン + ワークスペースごとの見出しボタン）は、最初に見つかった 1 つだけでなく
    // すべて disabled でなければならない。
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="New session"]',
      ),
    );
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const btn of buttons) {
      expect(btn.disabled).toBe(true);
    }
    // The blocking git poll's only consumer is hidden while paused.
    // デーモンを待たせる git ポーリングの唯一の利用先（worktree 作成メニュー）が一時停止中は隠れるので、
    // ポーリング自体も止める（過負荷のデーモンに余計な処理をさせない）。
    expect(capturedChrome.section!.gitBranchWanted).toBe(false);
  });

  // 【補足】上のテストの対照: 平常時は作成アクションが関数として存在し、git ポーリングも要求される。
  it('keeps menu creation actions and the git poll when not paused', async () => {
    connection.capabilities = {
      features: ['workspace_qualified_rest_core'],
      workspaces: [
        {
          id: 'ws-1',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'ws-2',
          cwd: '/tmp/second',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof connection.capabilities;
    renderSidebar({ onNewWorktreeSession: () => {} });
    await flushSidebar();
    expect(capturedChrome.menu!.actions?.['newSession']).toBeTypeOf('function');
    expect(capturedChrome.menu!.actions?.['newWorktreeSession']).toBeTypeOf(
      'function',
    );
    expect(capturedChrome.section!.gitBranchWanted).toBe(true);
  });

  // 【補足】ワークスペースに属さない「スタンドアロンセッション」（standalone_sessions_v1 機能）の一覧にも
  // newSessionDisabled=true が渡ることを確認する。
  it('passes newSessionDisabled to StandaloneRecents when the sidebar mounts it', async () => {
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    renderSidebar({
      overloadPaused: true,
      onLoadStandaloneSession: () => {},
      onStandaloneNotice: () => {},
    });
    await flushSidebar();
    // Assert directly on the standalone capture (no `recent ?? standalone`
    // union), so dropping `newSessionDisabled={newSessionDisabled}` on the
    // sidebar's `<StandaloneRecents>` turns this case red.
    // `recent ?? standalone` のような合成をせず standalone の捕捉値を直接検証する。こうすると、
    // サイドバーの `<StandaloneRecents>` から `newSessionDisabled={newSessionDisabled}` を消したときに
    // このテストが確実に失敗する。
    expect(capturedEntries.standalone).toBeDefined();
    expect(capturedEntries.standalone!.newSessionDisabled).toBe(true);
  });

  // 【補足】受け取る側の確認: モックではなく本物の StandaloneRecents（vi.importActual で取得）を単体描画し、
  // newSessionDisabled で見出しの New session ボタンが disabled になり、クリックしても呼ばれないこと。
  // 一覧取得を失敗させ、エラー状態の見出し（ボタン付き）を出させてから検証する。
  it('honors newSessionDisabled on the standalone header button', async () => {
    const { StandaloneRecents: RealStandaloneRecents } = await vi.importActual<
      typeof import('./StandaloneRecents')
    >('./StandaloneRecents');
    workspace.capabilities = {
      features: ['standalone_sessions_v1'],
    } as typeof workspace.capabilities;
    // The clean-empty state renders no header at all; a load error mounts
    // the error-state header with the New session button.
    // 正常かつ空の状態では見出し自体が描画されない。読込エラーにするとエラー状態の見出しが
    // New session ボタン付きでマウントされる。
    workspace.client.listStandaloneSessionsPage.mockRejectedValue(
      new Error('status unavailable'),
    );
    const standaloneNew = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <RealStandaloneRecents
            archiveState="active"
            currentSessionId={undefined}
            refreshKey={0}
            onNewSession={standaloneNew}
            newSessionDisabled
            onLoadSession={() => {}}
            onRenameSession={() => {}}
            onMutated={() => {}}
            onStatusChange={() => {}}
            onError={() => {}}
            onNotice={() => {}}
          />
        </I18nProvider>,
      );
    });
    // 【補足】非同期の一覧取得（reject）とエラー表示の反映を待つため、20ms だけ実時間で待つ。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(button).not.toBeNull();
    expect(button!.disabled).toBe(true);
    act(() => {
      button!.click();
    });
    expect(standaloneNew).not.toHaveBeenCalled();
  });

  // 【補足】ここから rail レイアウト（左端のアイコン列 + ホーム列）の検証。
  // 折りたたみ時はホーム列が hidden になるので、警告帯はホーム列ではなくナビゲーションレール側
  // （data-web-shell-navigation-rail）に出て、隠れていない（[hidden] 祖先が無い）ことを確認する。
  it('shows the warning in the collapsed rail outside the hidden home column', async () => {
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
      overloadDetail: 'Host load ratio 2.50, event-loop p99 20 ms (cpu_load).',
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
    expect(element!.getAttribute('title')).toContain('Host load ratio 2.50');
  });

  // 【補足】展開状態でもホーム以外のページ（例: scheduled-tasks）ではレール上にコンパクト版（文字なし、
  // アイコンのみで textContent が空）の警告を出す。
  it('shows the compact rail warning on a non-home page when expanded', async () => {
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'scheduled-tasks',
      overloadPaused: true,
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
    expect(element!.textContent).toBe('');
  });

  // 【補足】折りたたみレールでホームボタンにマウスを乗せる（pointerover、pointerType='mouse'）と
  // ホームのプレビュー（ポップオーバー）が開く。その時、警告帯は文書全体で 1 つだけで、
  // しかもポップオーバー内にあること（レール側と二重表示しない）を確認する。
  it('keeps exactly one warning when the home preview opens', async () => {
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      overloadPaused: true,
    });
    await flushSidebar();
    const home = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    );
    expect(home).not.toBeNull();
    const pointer = new MouseEvent('pointerover', {
      bubbles: true,
      composed: true,
    });
    Object.defineProperty(pointer, 'pointerType', { value: 'mouse' });
    act(() => {
      home!.dispatchEvent(pointer);
    });
    await flushSidebar();

    expect(
      document.querySelectorAll('[data-web-shell-overload-strip]'),
    ).toHaveLength(1);
    expect(
      document.querySelector(
        '[data-web-shell-home-popover] [data-web-shell-overload-strip]',
      ),
    ).not.toBeNull();
  });

  // 【補足】ホームで「Select sessions」（複数選択モード）を ON にすると警告帯は一旦消える（選択用 UI に
  // 置き換わる）。その状態のまま別ページへ移動しても、レールの警告は復活して見えること。
  // 選択モードの状態が持ち越されて警告が消えたままになる不具合の回帰テスト。
  it('keeps the rail warning when selection mode carries into a non-home page', async () => {
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      overloadPaused: true,
    });
    await flushSidebar();
    const select = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Select sessions"]',
    );
    expect(select).not.toBeNull();
    act(() => {
      select!.click();
    });
    expect(select!.getAttribute('aria-pressed')).toBe('true');
    expect(strip()).toBeNull();

    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'scheduled-tasks',
      overloadPaused: true,
    });
    await flushSidebar();

    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
  });

  // 【補足】チャネル（外部チャット連携などのセッション出所。session_source_metadata 機能で有効）ページを
  // 折りたたみレールで表示しても、レールの警告が見えていること。
  it('keeps the rail warning when a channels section is collapsed', async () => {
    connection.capabilities = {
      features: ['session_source_metadata'],
    } as typeof connection.capabilities;
    renderSidebar({
      collapsed: true,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: true,
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-section="channels"]'),
    ).not.toBeNull();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();
  });

  // 【補足】展開状態のチャネルページでも警告が出ること、そして過負荷が解消（overloadPaused=false）して
  // 再描画すると警告が消えることを確認する。
  it('keeps the rail warning in expanded channels, but not when healthy', async () => {
    connection.capabilities = {
      features: ['session_source_metadata'],
    } as typeof connection.capabilities;
    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: true,
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-section="channels"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();
    const element = strip();
    expect(element).not.toBeNull();
    expect(element!.closest('[data-web-shell-navigation-rail]')).not.toBeNull();
    expect(element!.closest('[hidden]')).toBeNull();

    renderSidebar({
      collapsed: false,
      layout: 'rail',
      activePage: 'channels',
      overloadPaused: false,
    });
    await flushSidebar();
    expect(strip()).toBeNull();
  });
});
