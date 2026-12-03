// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellSidebarSessionActionsOptions } from './WebShellSidebar';
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';
import sidebarStyles from './WebShellSidebar.module.css';
import { setLivePresence } from '../../live/live-presence';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: サイドバー（WebShellSidebar）の表示状態の永続化と、折りたたみ時・レール
// （左端のアイコン列）表示時の振る舞いを幅広く検証する UI テスト。主な検証対象:
// 1. セッショングループ/セクションの折りたたみ状態を localStorage（COLLAPSED_SESSION_SECTIONS_STORAGE_KEY）
//    に保存し、再マウント後も復元すること、壊れたデータや書き込み例外に耐えること。
// 2. 折りたたみ時のセッション切り替えポップオーバー（collapsed switcher）、検索ダイアログ、名前変更の挙動。
// 3. 実行中・承認待ち・バックグラウンド処理中・完了など、セッション状態マーカー/バッジの表示優先順位。
// 4. 複数ワークスペース（セカンダリ）の状態をレールの Home ボタンに集約する処理と、その一覧取得（ポーリング）条件。
// 5. サイドバー幅のドラッグ変更と、その保存値の扱い（コンテナ幅による上限など）。
// 6. 「Recent（最近のセッション）」セクションでの行の共有表示・選択・アーカイブ。
// デーモン接続・セッションカタログのフックは ../../test/sidebarHarness.ts の共通モックに差し替えている。

const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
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
// Stable identity across renders: the sidebar's useLayoutEffect depends on
// the controller object, and a fresh literal per render re-runs the effect
// (extra refreshQueries) on each render.
// 描画をまたいで同一のオブジェクトを保つ。サイドバーの useLayoutEffect はこのコントローラ
// オブジェクトに依存しており、描画ごとに新しいリテラルを渡すと毎回 effect が再実行され
// （余計な refreshQueries 呼び出しが発生し）てしまう。
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

// 【補足】vi.mock() でデーモン接続用の React フック群を差し替える（import より前に巻き上げて実行される）。
// 各フックは描画時に mocks を参照する遅延アロー関数で、常に同じオブジェクトを返す。
// useStreamingState は常に 'idle'（応答ストリーミング中でない）を返す。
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

// 【補足】セッションカタログ（一覧取得）フックの差し替え。useSessionCatalogQueries は vi.fn() なので、
// テストごとに mockImplementation でセカンダリワークスペースの一覧を返させたり、呼び出し引数
// （どのワークスペースを問い合わせたか）を検証したりできる。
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

// 【補足】vi.mock() 登録後にトップレベル await で動的 import し、テスト対象がモックを使うようにする。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } = await import(
  './collapsedSessionSections'
);

installSidebarDomShims();

// 【補足】セッション整理機能（グループ・ピン留め・色分け）を有効にした接続 capabilities。
// namedGroup はグループ一覧 API（listSessionGroups）が返す名前付きグループ "Backend" のデータ。
const organizationCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_organization'],
};

const namedGroup = {
  id: 'group-1',
  name: 'Backend',
  color: 'green' as const,
  order: 0,
  createdAt: '2026-07-04T00:00:00.000Z',
  updatedAt: '2026-07-04T00:00:00.000Z',
};

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

// 【補足】サイドバーを描画するヘルパー。第 1 引数 collapsed で折りたたみ状態を指定し、
// 第 2 引数で必要な props だけ上書きする（layout: 'rail' は左端アイコン列＋列表示、mobileOpen はモバイルのドロワー表示）。
// strict: true のときは React.StrictMode で包み、開発時の effect 二重実行でも壊れないかを確認できる。
// 同じ root に再度 render すると、再マウントではなく props 更新として扱われる点に注意。
function renderSidebar(
  collapsed = false,
  props: {
    archivedSessionsTarget?: HTMLElement | null;
    onNewSession?: () => Promise<boolean> | boolean;
    onSelectCurrentSession?: () => void;
    currentSessionActive?: boolean;
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    layout?: 'single' | 'rail';
    activePage?: string;
    containerWidth?: number;
    onOpenHome?: () => void;
    onCollapsedChange?: (collapsed: boolean) => void;
    mobileOpen?: boolean;
    onMobileClose?: () => void;
    footer?: false;
    sessionActions?: WebShellSidebarSessionActionsOptions;
    strict?: boolean;
    showLive?: boolean;
    onOpenLive?: () => void;
  } = {},
) {
  const sidebar = (
    <WebShellSidebar
      archivedSessionsTarget={props.archivedSessionsTarget}
      collapsed={collapsed}
      currentSessionActive={props.currentSessionActive}
      layout={props.layout}
      activePage={props.activePage}
      containerWidth={props.containerWidth}
      onOpenHome={props.onOpenHome}
      onOpenLive={props.onOpenLive}
      showLive={props.showLive}
      onCollapsedChange={props.onCollapsedChange ?? (() => {})}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenWorkflows={() => {}}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={props.onNewSession ?? (() => false)}
      onLoadSession={loadSession}
      onLoadStandaloneSession={props.onLoadStandaloneSession}
      onStandaloneNotice={props.onStandaloneNotice}
      onSelectCurrentSession={props.onSelectCurrentSession}
      mobileOpen={props.mobileOpen}
      onMobileClose={props.onMobileClose}
      footer={props.footer}
      onError={() => {}}
      sessionActions={props.sessionActions}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        {props.strict ? <StrictMode>{sidebar}</StrictMode> : sidebar}
      </I18nProvider>,
    );
  });
}

// 【補足】aria-label が label の section 要素から、折りたたみトグル（aria-expanded を持つボタン）を取得する。
function groupHeader(label: string): HTMLButtonElement {
  const section = container.querySelector<HTMLElement>(
    `section[aria-label="${label}"]`,
  );
  expect(section).not.toBeNull();
  const header = section!.querySelector<HTMLButtonElement>(
    'button[aria-expanded]',
  );
  expect(header).not.toBeNull();
  return header!;
}

// 【補足】各テスト前の初期化。モックはモジュールレベルで共有されているため、接続状態・一覧・モック関数を
// 毎回リセットし、既定のデータとして「Backend グループの API review」と「グループなしの Release notes」の
// 2 セッションを用意する。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.status = 'connected';
  connection.loadingTranscript = false;
  connection.error = undefined;
  connection.sessionId = null;
  connection.sessionContext = undefined;
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.listStandaloneSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  workspace.client.archiveStandaloneSessions.mockReset();
  workspaceActions.updateSessionOrganization.mockReset().mockResolvedValue({});
  active.archiveSession.mockClear();
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = organizationCapabilities;
  workspace.capabilities = organizationCapabilities;
  workspaceActions.listSessionGroups.mockReset();
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [namedGroup],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
  active.sessions = [
    makeSession('session-a', {
      displayName: 'API review',
      groupId: 'group-1',
    }),
    makeSession('session-b', {
      displayName: 'Release notes',
      groupId: null,
    }),
  ];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

// 【補足】折りたたみ状態の永続化を中心に、サイドバー全般（検索・状態マーカー・切り替えポップオーバー・
// アーカイブ・名前変更・Home プレビュー）を検証するメインのテスト群。
describe('WebShellSidebar collapsed session group persistence', () => {
  // 【補足】レール表示では、保存幅が小さくても二次列（セッション一覧列）に最低 220px を確保するため全体幅を 276px 以上にし、単一列表示（single）に戻すと保存幅そのものを使うこと。
  it.each([220, 260, 400])(
    'keeps at least 220px for the secondary column with saved total width %s',
    async (savedWidth) => {
      window.localStorage.setItem(
        'qwen-code-web-shell-sidebar-width',
        String(savedWidth),
      );
      renderSidebar(false, { layout: 'rail' });
      await flushSidebar();
      const sidebar = container.querySelector<HTMLElement>('aside')!;
      expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
        `${Math.max(savedWidth, 276)}px`,
      );
      expect(
        sidebar.style.getPropertyValue('--web-shell-sidebar-min-width'),
      ).toBe('276px');
      renderSidebar(false, { layout: 'single' });
      await flushSidebar();
      expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
        `${savedWidth}px`,
      );
    },
  );
  // 【補足】検索ボタンが上部行でアクティビティ表示切替ボタンの右に並び、プロジェクト見出しには無いこと。クリックすると上部行内ではなくダイアログ内に検索入力が開くこと。
  it('moves the session search to the right of the activity toggle', async () => {
    renderSidebar();
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    expect(topRow).not.toBeNull();
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    const activity = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(search).not.toBeNull();
    expect(activity).not.toBeNull();
    expect(search!.parentElement).toBe(activity!.parentElement);
    const controls = [...activity!.parentElement!.querySelectorAll('button')];
    expect(controls.indexOf(search!)).toBeGreaterThan(
      controls.indexOf(activity!),
    );

    const projectsHeader = container.querySelector<HTMLElement>(
      `.${sidebarStyles.projectsHeader}`,
    );
    expect(projectsHeader).not.toBeNull();
    expect(
      projectsHeader!.querySelector('button[aria-label="Search sessions"]'),
    ).toBeNull();

    click(search!);
    await flushSidebar();
    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  // 【補足】アクティビティ表示を開いている間はセッション検索ボタンを隠すこと。
  it('hides the session search while the activity view is open', async () => {
    renderSidebar();
    await flushSidebar();

    const activity = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    );
    expect(activity).not.toBeNull();
    act(() => click(activity!));
    await flushSidebar();

    expect(
      container.querySelector('button[aria-label="Search sessions"]'),
    ).toBeNull();
    const close = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close activity view"]',
    );
    expect(close).not.toBeNull();
    act(() => click(close!));
    await flushSidebar();
    expect(
      container.querySelector('button[aria-label="Search sessions"]'),
    ).not.toBeNull();
  });
  // 【補足】モバイルのドロワー表示でも検索はダイアログで開き、ドロワーの見出し部分を変化させないこと。
  it('opens search in a dialog without changing the mobile drawer header', async () => {
    renderSidebar(false, { mobileOpen: true });
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();

    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  // 【補足】狭い列表示でも検索ダイアログは列の外に開き、上部のブランド表示（ロゴ等）を保つこと。
  it('opens search outside a narrow column while preserving its brand', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '276');
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();

    const topRow = container.querySelector<HTMLElement>(
      `.${sidebarStyles.topRow}`,
    );
    const search = topRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();

    expect(
      topRow!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(topRow!.querySelector(`.${sidebarStyles.brandName}`)).not.toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  // 【補足】Channels セクション表示中は、検索ボタンが Channels セクションの見出しに置かれること。
  it('keeps the session search in the Channels section header', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_source_metadata', 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar(false, { layout: 'rail', activePage: 'channels' });
    await flushSidebar();

    const header = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sectionHeader}`,
    );
    expect(header).not.toBeNull();
    expect(header!.textContent).toContain('Channels');
    const search = header!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => click(search!));
    await flushSidebar();
    expect(
      header!.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).not.toBeNull();
  });
  // 【補足】モバイルのドロワーでは最小 220px・最大 512px の幅制約を使い、ドラッグしても幅や折りたたみを保存しないこと。閉じるボタンは onMobileClose だけを呼び、デスクトップ用の折りたたみ設定（localStorage）を書き換えないこと。
  it('uses drawer constraints and closes mobile without persisting desktop collapse', async () => {
    const onCollapsedChange = vi.fn();
    const onMobileClose = vi.fn();
    renderSidebar(false, {
      mobileOpen: true,
      onMobileClose,
      onCollapsedChange,
      footer: false,
    });
    await flushSidebar();

    const sidebar = container.querySelector<HTMLElement>('aside');
    expect(sidebar?.className).toContain(sidebarStyles.mobileOpen);
    expect(
      sidebar?.style.getPropertyValue('--web-shell-sidebar-min-width'),
    ).toBe('220px');
    expect(
      sidebar?.style.getPropertyValue('--web-shell-sidebar-max-width'),
    ).toBe('512px');

    const resizeHandle =
      container.querySelector<HTMLElement>('[role="separator"]');
    expect(resizeHandle).not.toBeNull();
    act(() => {
      resizeHandle!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 100, pointerId: 1 }),
      );
    });
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBeNull();

    const close = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse"]',
    );
    expect(close).not.toBeNull();
    expect(
      container.querySelectorAll(`.${sidebarStyles.footer} button`),
    ).toHaveLength(1);
    click(close!);

    expect(onMobileClose).toHaveBeenCalledOnce();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-collapsed'),
    ).toBeNull();
  });

  // 【補足】折りたたみ時のアイコンに、セカンダリワークスペースの承認待ち状態を反映すること。その際の一覧問い合わせはセカンダリ（/tmp/other）だけに対して行い、プライマリは既存の一覧で足りるので重複して問い合わせないこと。
  it('includes secondary workspace attention without querying the primary workspace', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(true);
    await flushSidebar();

    const activeQueryCalls = useSessionCatalogQueries.mock.calls
      .map((call) => call[1])
      .filter((queries) =>
        queries.some(
          (query: { options: { group?: string; pageSize?: number } }) =>
            query.options.group === 'all' && query.options.pageSize !== 100,
        ),
      );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const queries of activeQueryCalls) {
      expect(queries).toEqual([
        expect.objectContaining({
          routeKind: 'qualified',
          workspaceCwd: '/tmp/other',
        }),
      ]);
    }
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】プロンプト実行中はバックグラウンド用アイコンよりプロンプトのスピナーを優先して表示し、完了したら表示を消すこと。マーカーの aria-label/title の付け方（読み上げの重複回避）も検証する。
  it('prioritizes the prompt spinner over the background icon and clears it on completion', async () => {
    const taskSession = makeSession('background-session', {
      hasActivePrompt: true,
      hasRunningBackgroundTasks: true,
      activeWorkState: 'active',
    });
    const update = async (
      hasActivePrompt: boolean,
      hasRunningBackgroundTasks?: boolean,
    ) => {
      active.sessions = [
        { ...taskSession, hasActivePrompt, hasRunningBackgroundTasks },
      ];
      active.data = active.sessions;
      renderSidebar(false);
      await flushSidebar();
    };
    const busyMarker = () =>
      container.querySelector(`.${sidebarStyles.sessionLoading}`);
    const isBackgroundBusy = () =>
      busyMarker()?.classList.contains(
        sidebarStyles.sessionLoadingBackground,
      ) === true;
    await update(true, true);
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    // The dot is prompt-gated, so during a turn the busy marker is the only
    // surface left that can name the background work.
    // ドットはプロンプト実行中かどうかで表示が決まるため、ターン中はバックグラウンド処理を
    // 名前付きで示せるのは処理中マーカーだけになる。
    expect(busyMarker()?.getAttribute('aria-label')).toBe('Running');
    expect(busyMarker()?.getAttribute('title')).toBe(
      'Running · Background tasks running',
    );
    expect(isBackgroundBusy()).toBe(true);
    await update(false, true);
    expect(
      container.querySelector('[data-web-shell-session-running]'),
    ).toBeNull();
    const icon = container.querySelector(
      '[data-web-shell-session-background-running]',
    );
    expect(icon?.getAttribute('aria-label')).toBe('Background tasks running');
    expect(icon?.querySelector('svg')).toBeNull();
    expect(container.querySelector('[aria-label="Active work"]')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();
    // The dot is the named carrier in this shape, so the marker must stay
    // unnamed and carry no title: the row would otherwise announce the same
    // string twice, and the title only repeats it.
    // この形ではドットが名前付きの表示役なので、マーカーは名前も title も持ってはならない。
    // そうでないと行が同じ文字列を二度読み上げてしまい、title も同じ内容の繰り返しになるだけ。
    expect(busyMarker()?.getAttribute('aria-label')).toBeNull();
    expect(busyMarker()?.getAttribute('title')).toBeNull();
    expect(
      container.querySelectorAll('[aria-label="Background tasks running"]')
        .length,
    ).toBe(1);
    expect(isBackgroundBusy()).toBe(true);
    await update(false, false);
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    expect(isBackgroundBusy()).toBe(false);
    expect(busyMarker()?.getAttribute('title')).toBeNull();
    await update(false);
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    expect(isBackgroundBusy()).toBe(false);
  });

  // 【補足】バックグラウンド処理だけが動いている（ターンや作業状態は idle）セッションでも処理中マーカーを残し、アーカイブを無効にすること。
  it('keeps the busy marker when background work is the only activity', async () => {
    // A monitor holds no active-work category, so the daemon grades the row
    // idle while background tasks are running. Reading only the turn and
    // active-work terms would drop the marker here and leave the row looking
    // finished — and would leave Archive enabled on a row that says it is busy.
    // モニター（監視）型の処理は作業中カテゴリを持たないため、バックグラウンドタスクが動いていても
    // デーモンは行を idle と判定する。ターンと作業状態だけを見るとここでマーカーが消え、行が完了した
    // ように見えてしまう。さらに「処理中」と表示している行でアーカイブが有効なままになってしまう。
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
      ],
    };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
    active.sessions = [
      makeSession('monitor-only', {
        hasActivePrompt: false,
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    active.data = active.sessions;
    renderSidebar(false);
    await flushSidebar();
    const marker = container.querySelector(`.${sidebarStyles.sessionLoading}`);
    expect(marker).not.toBeNull();
    expect(marker?.getAttribute('aria-label')).toBeNull();
    expect(
      marker?.classList.contains(sidebarStyles.sessionLoadingBackground),
    ).toBe(true);
    expect(
      container.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();

    const row = [
      ...container.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((element) => element.textContent?.includes('monitor-only'))!;
    const trigger = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();
    const archiveItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes('Archive'));
    expect(archiveItem).toBeDefined();
    expect(archiveItem!.hasAttribute('data-disabled')).toBe(true);
  });

  // 【補足】ライブ開始中の行では状態ドットが専用スピナーに置き換わるため、マーカー側がバックグラウンド処理の名前（aria-label）を持つこと。
  it('names background work on the marker when a live-starting row hides the dot', async () => {
    // A live-starting row swaps the status dot for its own spinner, so the
    // marker becomes the only carrier and must take the name back.
    // ライブ開始中の行は状態ドットを専用のスピナーに置き換えるので、マーカーが唯一の表示役となり、
    // 名前（aria-label）を取り戻す必要がある。
    active.sessions = [
      makeSession('live-bg', {
        hasRunningBackgroundTasks: true,
        activeWorkState: 'idle',
      }),
    ];
    active.data = active.sessions;
    setLivePresence(workspace.client, {
      state: 'starting',
      coordinator: { workspaceCwd: '/tmp/project', sessionId: 'live-bg' },
    });
    try {
      renderSidebar(false);
      await flushSidebar();
      expect(
        container.querySelector('[data-web-shell-session-background-running]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-live-starting-session]'),
      ).not.toBeNull();
      const marker = container.querySelector(
        `.${sidebarStyles.sessionLoading}`,
      );
      expect(marker?.getAttribute('aria-label')).toBe(
        'Background tasks running',
      );
    } finally {
      setLivePresence(workspace.client, undefined);
    }
  });

  // 【補足】セカンダリワークスペースのセッションが完了したことを、折りたたみ時のアイコンに（未読の完了として）表示すること。
  it('shows completion from a secondary workspace on the collapsed icon', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let running = true;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: running,
            }),
          ],
        },
        loading: false,
      },
    ]);

    renderSidebar(true);
    await flushSidebar();
    running = false;
    renderSidebar(true);
    await flushSidebar();

    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】全画面ページ（Plugins など）で Home 列が隠れている間は、レールの Home ボタンにセカンダリワークスペースの要対応ドットを出し、そのための一覧取得を有効にすること。
  it('includes secondary workspace attention on the rail Home button while a full page is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();

    // The Home column is hidden behind the Plugins page, so the rail Home
    // button carries the attention dot and the secondary queries must load
    // even though the sidebar is not collapsed.
    // Plugins ページの裏に Home 列が隠れているので、レールの Home ボタンが要対応ドットを担う。
    // そのため、サイドバーが折りたたまれていなくてもセカンダリワークスペースの一覧取得を行う必要がある。
    const activeQueryCalls = useSessionCatalogQueries.mock.calls.filter(
      (call) =>
        call[1].some(
          (query: {
            options: {
              group?: string;
              archiveState?: string;
              pageSize?: number;
            };
          }) =>
            query.options.group === 'all' &&
            query.options.archiveState === 'active' &&
            query.options.pageSize !== 100,
        ),
    );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const call of activeQueryCalls) {
      expect(call[2]).toMatchObject({ autoLoad: true });
    }
    // Nothing is running, so polling must idle instead of pinning every
    // secondary workspace to the active cadence.
    // 何も実行中でないので、ポーリングはアイドル周期にすべきで、すべてのセカンダリワークスペースを
    // 実行中向けの短い周期に固定してはならない。
    expect(activeQueryCalls[activeQueryCalls.length - 1]![2]).toMatchObject({
      pollIntervalMs: 30_000,
    });
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】全画面ページ表示中に、セカンダリワークスペースのセッション完了をレールの Home ボタンに表示すること。
  it('shows completion from a secondary workspace on the rail Home button while a full page is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let running = true;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: running,
            }),
          ],
        },
        loading: false,
      },
    ]);

    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    const lastActiveCall = () =>
      useSessionCatalogQueries.mock.calls
        .filter((call) =>
          call[1].some(
            (query: { options: { group?: string; archiveState?: string } }) =>
              query.options.group === 'all' &&
              query.options.archiveState === 'active',
          ),
        )
        .at(-1);
    expect(lastActiveCall()?.[2]).toMatchObject({ pollIntervalMs: 2_000 });
    running = false;
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();

    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】Home 列が見えている間にユーザーが目の前で見ていた完了は、全画面ページに戻っても未読完了バッジとして表示しないこと（古い保持ページを基準にした誤検知を防ぐ）。
  it('does not badge a completion the user watched while the Home column was visible', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    let pageState: 'freshRunning' | 'retainedRunning' | 'freshIdle' =
      'freshRunning';
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-session', {
              workspaceCwd: '/tmp/other',
              hasActivePrompt: pageState !== 'freshIdle',
            }),
          ],
        },
        loading: false,
        ...(pageState !== 'retainedRunning' ? { updatedAt: Date.now() } : {}),
      },
    ]);

    // A full page records the secondary session as running in the
    // baseline.
    // 全画面ページ表示中に、セカンダリのセッションが「実行中」であることを基準状態（baseline）として記録する。
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();

    // Back Home the queries stop, and the session finishes while visible.
    // Home に戻ると一覧取得は止まり、その間に（画面に見えている状態で）セッションが完了する。
    renderSidebar(false, { layout: 'rail', activePage: 'home' });
    await flushSidebar();
    pageState = 'retainedRunning';

    // Returning to a full page re-subscribes against the store's retained
    // page: frozen at runnin during the visible window, with no stamp to
    // prove otherwise. Installing it as the baseline would make the next
    // poll diff against pre-visible rows.
    // 全画面ページに戻ると、ストアに保持されたページに対して再購読する。そのページは見えていた間
    // 「実行中」のまま凍結されており、それを否定するタイムスタンプも無い。これを基準状態にすると、
    // 次のポーリング結果が「見える前の行」と比較されてしまう（完了を未読と誤判定する）。
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();

    // The armed poll then lands the first truly fresh page (idle): the
    // completion happened on screen, so nothing unread may be painted —
    // not the badge, not the accessible name.
    // その後、予約されたポーリングで初めて本当に新しいページ（idle）が届く。完了は画面上で起きたので、
    // 未読表示は一切出してはならない。バッジも、読み上げ名（accessible name）もだめ。
    pageState = 'freshIdle';
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();
    const homeTrigger = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeTrigger.getAttribute('aria-label')).not.toContain('Finished');
  });

  // 【補足】セカンダリワークスペースの一覧を更新（ポーリング）していない間は、その古い状態を根拠に要対応ドットや読み上げ名を出し続けないこと。
  it('does not certify secondary workspace status while it is not being refreshed', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation(() => [
      {
        page: {
          sessions: [
            makeSession('secondary-approval', {
              workspaceCwd: '/tmp/other',
              isWaitingForPermission: true,
            }),
          ],
        },
        loading: false,
      },
    ]);
    const homeTrigger = () =>
      container.querySelector<HTMLElement>('[data-web-shell-home-trigger]')!;

    // While a full page hides the Home column, the secondary catalog is
    // refreshed and the dot plus accessible name carry the waiting state.
    // 全画面ページが Home 列を隠している間はセカンダリの一覧が更新され続け、ドットと読み上げ名が
    // 「待機中」の状態を伝える。
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
    expect(homeTrigger().getAttribute('aria-label')).toContain(
      'Waiting for approval',
    );

    // With the Home column visible the secondary catalog is unloaded and
    // unpolled: the retained page may resolve elsewhere, so neither the dot
    // nor the accessible name may keep certifying it.
    // Home 列が見えているとセカンダリの一覧は読み込み解除・ポーリング停止される。保持されたページは
    // 別の場所で解決されている可能性があるので、ドットも読み上げ名もそれを根拠に表示し続けてはならない。
    renderSidebar(false, { layout: 'rail', activePage: 'home' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector('[data-web-shell-collapsed-session-status]'),
    ).toBeNull();
    expect(homeTrigger().getAttribute('aria-label')).not.toContain(
      'Waiting for approval',
    );

    // Hiding the Home column re-arms the queries: the still-waiting
    // session must come back — supplementing it would over-gate.
    // Home 列を隠すと一覧取得が再開される。まだ待機中のセッションは再表示されなければならない
    // （補完して出し続けると過剰に絞り込むことになる）。
    renderSidebar(false, { layout: 'rail', activePage: 'plugins' });
    await flushSidebar();
    expect(
      homeTrigger().querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】Live セクション表示中（プロジェクトのセッションが一覧に出ない）も、レールの Home ボタンにセカンダリの要対応ドットを出すこと。
  it('includes secondary workspace attention on the rail Home button while the Live section is open', async () => {
    const multiWorkspaceCapabilities = {
      ...organizationCapabilities,
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = multiWorkspaceCapabilities;
    workspace.capabilities = multiWorkspaceCapabilities;
    useSessionCatalogQueries.mockImplementation((_client, queries) => {
      const activeQueries = queries.filter(
        (query: { options: { group?: string } }) =>
          query.options.group === 'all',
      );
      if (activeQueries.length === 0) return [];
      return [
        {
          page: {
            sessions: [
              makeSession('secondary-approval', {
                workspaceCwd: '/tmp/other',
                isWaitingForPermission: true,
              }),
            ],
          },
        },
      ];
    });

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'live',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();

    // The Live section lists no project sessions, so the rail Home button
    // carries the attention dot and the secondary queries must load even
    // though the sidebar is neither collapsed nor behind a full page.
    // Live セクションはプロジェクトのセッションを一覧表示しないので、レールの Home ボタンが要対応ドットを担う。
    // そのため、サイドバーが折りたたまれておらず全画面ページの裏でもないのに、セカンダリの一覧取得を行う必要がある。
    const activeQueryCalls = useSessionCatalogQueries.mock.calls.filter(
      (call) =>
        call[1].some(
          (query: {
            options: {
              group?: string;
              archiveState?: string;
              pageSize?: number;
            };
          }) =>
            query.options.group === 'all' &&
            query.options.archiveState === 'active' &&
            query.options.pageSize !== 100,
        ),
    );
    expect(activeQueryCalls.length).toBeGreaterThan(0);
    for (const call of activeQueryCalls) {
      expect(call[2]).toMatchObject({ autoLoad: true });
    }
    // Nothing is running, so polling must idle instead of pinning the
    // section view to the active cadence.
    // 何も実行中でないので、ポーリングはアイドル周期にすべきで、セクション表示を実行中向けの周期に固定してはならない。
    expect(activeQueryCalls[activeQueryCalls.length - 1]![2]).toMatchObject({
      pollIntervalMs: 30_000,
    });
    expect(
      container.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】折りたたみ時のプロジェクトアイコンに、複数セッションの中で最も優先度の高い状態（例: 承認待ち > 実行中）を表示すること。
  it('shows the highest-priority session status on the collapsed project icon', async () => {
    active.sessions = [
      makeSession('session-status', {
        displayName: 'Needs attention',
        hasActivePrompt: true,
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger?.getAttribute('aria-label')).toContain(
      'Waiting for approval',
    );
    expect(
      trigger?.querySelector(
        '[data-web-shell-collapsed-session-status="approval"]',
      ),
    ).not.toBeNull();

    active.sessions = [
      makeSession('session-status', {
        displayName: 'Needs attention',
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    expect(
      trigger
        ?.querySelector('[data-web-shell-collapsed-session-status="question"]')
        ?.classList.contains(sidebarStyles.collapsedSessionStatusQuestion),
    ).toBe(true);

    active.sessions = [makeSession('session-status')];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    expect(
      trigger?.querySelector(
        '[data-web-shell-collapsed-session-status="completed"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】展開表示の要対応ピル（小さな札）は短いラベルを表示しつつ、スクリーンリーダー向けの aria-label には完全な説明を持つこと。
  it('shows the expanded attention pill short label with the full accessible name', async () => {
    active.sessions = [
      makeSession('attention-approval', {
        displayName: 'Needs approval',
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    let pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Approval');
    expect(pill?.getAttribute('aria-label')).toBe('Waiting for approval');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(false);

    active.sessions = [
      makeSession('attention-approval-and-input', {
        displayName: 'Needs approval and input',
        isWaitingForPermission: true,
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Approval');
    expect(pill?.getAttribute('aria-label')).toBe('Waiting for approval');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(false);

    active.sessions = [
      makeSession('attention-input', {
        displayName: 'Needs input',
        isWaitingForUserQuestion: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    pill = container.querySelector<HTMLElement>(
      `.${sidebarStyles.sessionAttention}`,
    );
    expect(pill?.textContent).toBe('Input');
    expect(pill?.getAttribute('aria-label')).toBe('User input needed');
    expect(
      pill?.classList.contains(sidebarStyles.sessionAttentionUserInput),
    ).toBe(true);
  });

  // 【補足】セッション概要に artifactCount（成果物の数）があれば、onLoadSession の第 3 引数として渡すこと。
  it('forwards the session artifact count to onLoadSession when the summary carries one', async () => {
    // The click-time hint path: a summary with artifactCount must reach
    // onLoadSession as a third argument; without one the call keeps its
    // two-argument shape (pinned by the collapsed-switcher tests below).
    // クリック時のヒント経路: artifactCount を持つ概要なら onLoadSession の第 3 引数に届けなければならない。
    // 持たない場合は呼び出しが 2 引数の形のまま（後述の折りたたみ切り替えのテストで固定している）。
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(false);
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('API review'));
    expect(row).toBeDefined();
    await act(async () => click(row!));

    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  // 【補足】折りたたみ時でもプロジェクトのアイコンからセッション切り替えポップオーバーを開き、セッションを選んで開けること。
  it('keeps project sessions available from the collapsed sidebar', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    workspace.capabilities = connection.capabilities;
    pinned.sessions = [
      makeSession('session-pinned', {
        displayName: 'Pinned task',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    archived.sessions = [
      makeSession('session-archived', {
        displayName: 'Archived task',
      }),
    ];
    archived.data = archived.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();

    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.textContent).toContain('API review');
    expect(switcher?.textContent).toContain('Pinned task');
    expect(switcher?.textContent).not.toContain('Archived');
    expect(
      switcher?.querySelector('button[aria-label="Search sessions"]'),
    ).not.toBeNull();

    act(() => click(trigger!));
    await flushSidebar();
    const clickedSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(clickedSwitcher).not.toBeNull();

    const session = Array.from(
      clickedSwitcher?.querySelectorAll<HTMLElement>('[role="button"]') ?? [],
    ).find((row) => row.textContent?.includes('API review'));
    expect(session).not.toBeNull();

    act(() => {
      session!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      click(session!);
      const outsideInput = document.createElement('input');
      document.body.appendChild(outsideInput);
      outsideInput.focus();
      outsideInput.remove();
    });
    await flushSidebar();

    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project');
    let openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(openSwitcher?.dataset.state).toBe('open');

    act(() => {
      openSwitcher?.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(
      openSwitcher === null || openSwitcher.dataset.state === 'closed',
    ).toBe(true);
  });

  // 【補足】切り替えポップオーバーで現在のセッションを選んでも再読み込みせず、ポップオーバーも開いたままにすること。
  it('keeps the switcher open without reloading the current session', async () => {
    connection.sessionId = 'session-a';
    const onSelectCurrentSession = vi.fn();
    renderSidebar(true, { onSelectCurrentSession });
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const session = Array.from(
      switcher?.querySelectorAll<HTMLElement>('[role="button"]') ?? [],
    ).find((row) => row.textContent?.includes('API review'));
    expect(session).not.toBeNull();

    act(() => click(session!));
    await flushSidebar();

    expect(onSelectCurrentSession).toHaveBeenCalledTimes(1);
    expect(loadSession).not.toHaveBeenCalled();
    const openSwitcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(openSwitcher?.dataset.state).toBe('open');
  });

  // 【補足】切り替えポップオーバー内でセッションの操作メニューを開いても、ポップオーバー自体は閉じないこと。
  it('keeps the collapsed session switcher open for session actions', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(moreActions).not.toBeNull();

    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.style.zIndex).toBe(
      'calc(var(--web-shell-popover-z-index, 1000) + 1)',
    );
    expect(switcher?.dataset.state).toBe('open');
  });

  // 【補足】タッチ端末（粗いポインター）では、Recent の操作メニューが切り替えポップオーバーの内側に表示されること。
  it('keeps a coarse-pointer Recent menu inside the collapsed switcher', async () => {
    const previousMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === TOUCH_COMPOSER_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      active.sessions = [
        makeSession('session-a', {
          displayName: 'Recent coarse row',
          isPinned: false,
        }),
      ];
      active.data = active.sessions;
      const capabilities = {
        qwenCodeVersion: '1.2.3',
        features: [
          'session_organization',
          'session_archive',
          'workspace_qualified_rest_core',
          'standalone_sessions_v1',
        ],
      };
      connection.capabilities = capabilities;
      workspace.capabilities = capabilities;
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: active.sessions,
      });
      renderSidebar(true, { layout: 'single' });
      await flushSidebar();

      const trigger = container.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-trigger]',
      );
      act(() => {
        trigger?.dispatchEvent(
          new PointerEvent('pointerover', { bubbles: true }),
        );
      });
      await flushSidebar();

      const switcher = document.querySelector<HTMLElement>(
        '[data-web-shell-collapsed-session-switcher]',
      );
      const recent = switcher?.querySelector('[data-testid="recent-sessions"]');
      const more = recent?.querySelector<HTMLElement>(
        'button[aria-label="More actions"]',
      );
      expect(more).not.toBeNull();
      act(() => {
        more!.click();
      });
      await flushSidebar();
      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-session-action-sheet]',
      );
      expect(sheet).not.toBeNull();

      await act(async () => {
        switcher?.dispatchEvent(
          new PointerEvent('pointerout', { bubbles: true }),
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(switcher?.dataset.state).toBe('open');
      expect(
        document.querySelector('[data-web-shell-session-action-sheet]'),
      ).not.toBeNull();
    } finally {
      window.matchMedia = previousMatchMedia;
    }
  });

  // 【補足】切り替えポップオーバー内からセッションを削除しても、ポップオーバーは開いたままであること。
  it('keeps the collapsed session switcher open when deleting a session', async () => {
    active.deleteSession.mockClear();
    active.deleteSession.mockResolvedValue(true);
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger?.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    act(() => {
      moreActions?.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const deleteItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.trim() === 'Delete');
    expect(deleteItem).not.toBeUndefined();
    act(() => click(deleteItem!));
    await flushSidebar();
    expect(switcher?.dataset.state).toBe('open');

    const confirmDelete = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Delete');
    expect(confirmDelete).not.toBeUndefined();
    act(() => click(confirmDelete!));
    await flushSidebar();

    expect(active.deleteSession).toHaveBeenCalledWith('session-a');
    expect(switcher?.dataset.state).toBe('open');
  });

  // 【補足】長いセッション名でも省略せずに完全な名前を DOM に描画すること（見た目の省略は CSS 側で行う）。
  it('renders the complete session name', async () => {
    renderSidebar();
    await flushSidebar();

    const sessionName = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'API review',
    );
    expect(sessionName?.textContent).toContain('API review');
  });

  // 【補足】アーカイブ済みセッションの名前も完全に描画し、キーボード操作の無い行をタブ移動の対象にしないこと。
  it('renders the complete archived session name', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    archived.sessions = [
      makeSession('session-archived', {
        displayName: 'Archived task',
        isArchived: true,
      }),
    ];
    archived.data = archived.sessions;

    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();

    const sessionName = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'Archived task',
    );
    expect(sessionName?.textContent).toContain('Archived task');

    // The archived row has no keyboard interaction, so it must not be an
    // inert tab stop.
    // アーカイブ済みの行にはキーボード操作が無いので、何もしないタブ停止位置（tab stop）にしてはならない。
    const archivedRow = sessionName?.closest<HTMLElement>(
      '[class*="archivedRow"]',
    );
    expect(archivedRow).not.toBeNull();
    expect(archivedRow!.tabIndex).toBe(-1);
  });

  // 【補足】サイドバーが折りたたまれていても、設定画面側のアーカイブ一覧は描画されること。
  it('renders archived settings while the sidebar is collapsed', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };
    archived.sessions = [
      makeSession('collapsed-archive', {
        displayName: 'Collapsed archive',
        isArchived: true,
      }),
    ];
    archived.data = archived.sessions;
    renderSidebar(true, { archivedSessionsTarget });
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toContain('Collapsed archive');
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Collapsed archive',
    );
  });

  // 【補足】デーモンがアーカイブ機能（session_archive）を持たない場合は、アーカイブ一覧を取得しにいかないこと。
  it('does not refresh workspace archives without the archive capability', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();
  });

  // 【補足】アーカイブ一覧は設定画面の描画先があるときだけ読み込み、設定画面に入り直すたびに再取得すること。
  it('loads archived sessions only in settings and refreshes on re-entry', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_archive'],
    };

    renderSidebar();
    await flushSidebar();
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Archived',
    );

    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledTimes(1);
    expect(refreshSessionCatalogQueries).toHaveBeenLastCalledWith([
      expect.objectContaining({
        routeKind: 'legacy',
        workspaceCwd: '/tmp/project',
        options: expect.objectContaining({ archiveState: 'archived' }),
      }),
    ]);

    renderSidebar();
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toBe('');
    renderSidebar(false, { archivedSessionsTarget });
    await flushSidebar();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledTimes(2);
  });

  // 【補足】折りたたんだセクション ID を qwen-code-web-shell-* 形式の localStorage キーで保存すること。
  it('writes collapsed section ids with the qwen-code-web-shell-* key', async () => {
    renderSidebar();
    await flushSidebar();

    const backend = container.querySelector<HTMLElement>(
      'section[aria-label="Backend"]',
    );
    expect(backend?.textContent).toContain('API review');
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    expect(backend?.textContent).not.toContain('API review');
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY),
    ).toBe(JSON.stringify(['group:group-1']));
  });

  // 【補足】名前付きグループを折りたたむと、再マウント後も折りたたまれたままであること（永続化の基本動作）。
  it('keeps a collapsed named group collapsed across remount', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['group:group-1']),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    const backend = container.querySelector<HTMLElement>(
      'section[aria-label="Backend"]',
    );
    expect(backend?.textContent).not.toContain('API review');
    expect(container.textContent).toContain('Release notes');
  });

  // 【補足】折りたたみを解除したグループは、再マウント後も展開されたままであること。
  it('keeps an expanded group expanded across remount after clearing collapse', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['group:group-1']),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();
    expect(container.textContent).toContain('API review');
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY),
    ).toBe(JSON.stringify([]));

    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container.appendChild(document.createElement('div')));
    archivedSessionsTarget = container.appendChild(
      document.createElement('div'),
    );
    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('API review');
  });

  // 【補足】localStorage の値が壊れた JSON でも例外を出さず、既定の状態で描画できること。
  it('tolerates corrupt localStorage data', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      'not valid json',
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('API review');
  });

  // 【補足】localStorage の値が配列以外の JSON（オブジェクト等）なら無視すること。
  it('ignores non-array localStorage payloads', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify({ group: 'group-1' }),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】localStorage.setItem が例外を投げても（容量超過やプライベートモードなど）クラッシュしないこと。
  it('does not crash when localStorage.setItem throws', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】初回の一覧読み込み後に途中から現れた新しいセクション（例: セッションに色を付けて生まれる color:red）は、自動的に折りたたまれた状態で追加されること。
  it('auto-collapses a brand-new section that appears mid-session', async () => {
    renderSidebar();
    await flushSidebar();
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('section[aria-label="Red"]')).toBeNull();

    // Keep the same React root so the first-catalog latch stays flipped.
    // Color sections are derived from the session list, so tagging a session
    // mid-session invents a new `color:red` section id.
    // 同じ React ルートを使い続け、「初回の一覧読み込み済み」フラグを立てたままにする。
    // 色セクションはセッション一覧から導出されるため、途中でセッションに色を付けると新しい
    // `color:red` セクション ID が生まれる。
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
      }),
      makeSession('session-b', {
        displayName: 'Release notes',
        groupId: null,
        color: 'red',
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const redHeader = groupHeader('Red');
    expect(redHeader.getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('section[aria-label="Red"]')?.textContent,
    ).not.toContain('Release notes');
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】複数種類のセクション（グループ・色など）の折りたたみ状態を復元し、1 つを展開しても他のセクション ID は保存値から消さないこと。
  it('restores multiple section kinds and keeps sibling ids when one is removed', async () => {
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
      }),
      makeSession('session-b', {
        displayName: 'Release notes',
        groupId: null,
      }),
      makeSession('session-c', {
        displayName: 'Hotfix',
        groupId: null,
        color: 'red',
      }),
    ];
    active.data = active.sessions;
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(['color:red', 'group:group-1', 'recent']),
    );

    renderSidebar();
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
    expect(groupHeader('Ungrouped').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(groupHeader('Red').getAttribute('aria-expanded')).toBe('false');

    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('true');
    expect(groupHeader('Ungrouped').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(groupHeader('Red').getAttribute('aria-expanded')).toBe('false');
    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual(['color:red', 'recent']);
  });

  // 【補足】プライマリワークスペースの折りたたみ操作が、他ワークスペースに紐づく保存済み折りたたみ ID を上書きしないこと。
  it('does not clobber workspace-scoped collapse ids when primary toggles', async () => {
    window.localStorage.setItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify([
        'group:group-1',
        'ws:other|group:g2',
        'ws:other|ungrouped',
      ]),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(groupHeader('Backend')));
    await flushSidebar();

    expect(
      JSON.parse(
        window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ??
          '[]',
      ),
    ).toEqual(['ws:other|group:g2', 'ws:other|ungrouped']);
  });

  // 【補足】ポインターが離れたときに仕掛けた 150ms の閉じるタイマーが、その間に開き直したポップオーバーを閉じてしまわないこと。
  it('does not let a stale hover-close timer close a reopened switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-collapsed-session-switcher]'),
    ).not.toBeNull();

    // Pointer leave arms the 150ms close timer; a reopen (tap on touch,
    // Enter on the keyboard) inside that window must cancel it.
    // ポインターが離れると 150ms 後に閉じるタイマーが仕掛けられる。その間の開き直し（タッチでのタップや
    // キーボードの Enter）はタイマーを取り消さなければならない。
    act(() => {
      trigger!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    act(() => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    expect(switcher?.dataset.state).toBe('open');
  });

  // 【補足】追跡中のメニューが（ポーリングで行が消えるなどして）閉じイベント無しでアンマウントされても、ポップオーバーが閉じられなくならないこと。
  it('lets the switcher close after a tracked menu unmounts', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(moreActions).not.toBeNull();
    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // A poll removes the row, unmounting the row's open menu without Radix
    // ever emitting a close event.
    // ポーリングで行が消えると、その行で開いていたメニューは Radix が閉じイベントを一度も出さないまま
    // アンマウントされる。
    active.sessions = active.sessions.filter(
      (session) => session.sessionId !== 'session-a',
    );
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const reopened = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(reopened).not.toBeNull();
    act(() => {
      reopened!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after === null || after.dataset.state === 'closed').toBe(true);
  });

  // 【補足】独自実装のグループ選択メニューを開いている間は、その下の切り替えポップオーバーを開いたままにすること。
  it('keeps the switcher open while the group picker is open', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const moreActions = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    expect(moreActions).not.toBeNull();
    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const groupItem = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Group'));
    expect(groupItem).not.toBeNull();
    act(() => {
      click(groupItem!, true);
    });
    await flushSidebar();

    // The bespoke group picker (plain role="menu", no Radix data-slot) must
    // keep the switcher underneath it open.
    // 独自実装のグループ選択メニュー（素の role="menu" で Radix の data-slot を持たない）も、
    // その下にある切り替えポップオーバーを開いたままにさせなければならない。
    expect(switcher?.dataset.state).toBe('open');
    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(
      document
        .querySelector('[data-web-shell-collapsed-session-switcher]')
        ?.getAttribute('data-state'),
    ).toBe('open');
  });

  // 【補足】検索入力がキーボードフォーカスを持っている間は、切り替えポップオーバーを閉じないこと。
  it('keeps the switcher open while search owns keyboard focus', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const search = switcher?.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(search).not.toBeNull();
    act(() => {
      search!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(input).not.toBeNull();
    act(() => {
      input!.focus();
    });
    expect(document.activeElement).toBe(input);

    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: true }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after).not.toBeNull();
    expect(after?.dataset.state).toBe('open');
    act(() => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(after?.dataset.state).toBe('open');
  });

  // 【補足】折りたたみ時の切り替えポップオーバーからセッションを選んだら、検索を閉じること。
  it('closes search when selecting a session from the collapsed switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(document.querySelector('[role="dialog"] input')).not.toBeNull();

    const row = Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project');
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
  });

  // 【補足】検索結果から artifactCount を持つセッションを選んだときも、onLoadSession に成果物数を渡すこと。
  it('forwards the artifact count when search selects a counted session', async () => {
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        groupId: 'group-1',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const row = Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  // 【補足】サイドバーを展開したら、折りたたみ時の検索状態をリセットすること。
  it('resets collapsed search state when the sidebar expands', async () => {
    renderSidebar(true);
    await flushSidebar();
    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    const search = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    act(() =>
      search!.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'no-match');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(switcher!.textContent).toContain('API review');
    expect(switcher!.textContent).toContain('Release notes');
    renderSidebar(false);
    await flushSidebar();

    expect(container.querySelector('[class*="projectSearch"]')).toBeNull();
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(container.textContent).toContain('API review');
    expect(container.textContent).not.toContain('No matching sessions.');
  });

  // 【補足】キーボードで開いた切り替えポップオーバーは、マウスが一瞬かすめてもポインター操作扱いに変わらず、閉じたときにフォーカスをトリガーボタンへ戻すこと。
  it('keeps keyboard semantics when a pointer grazes the open switcher', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();

    // Keyboard open: Enter activates the focused trigger; the keydown marks
    // the open as keyboard-initiated before the click opens the popover.
    // キーボードで開く: Enter でフォーカス中のトリガーを起動する。クリックがポップオーバーを開く前に、
    // keydown によって「キーボード起点で開いた」と記録される。
    act(() => {
      trigger!.focus();
    });
    act(() => {
      trigger!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    act(() => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.dataset.state).toBe('open');

    // A mouse graze over the content must not convert the keyboard-opened
    // switcher to pointer semantics.
    // 内容の上をマウスがかすめても、キーボードで開いた切り替えポップオーバーをポインター操作の扱いに
    // 変えてはならない。
    act(() => {
      switcher!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });

    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.focus();
    });
    expect(document.activeElement).toBe(searchButton);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    // Radix dispatches the close-time focus restoration from a 0ms timer.
    // Radix は閉じたときのフォーカス復元を 0ms タイマーから実行する（そのためタイマーを進める必要がある）。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const after = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(after === null || after.dataset.state === 'closed').toBe(true);
    // Focus must return to the trigger, not drop to the body.
    // フォーカスは body に落ちるのではなく、トリガーボタンに戻らなければならない。
    expect(document.activeElement).toBe(trigger);
  });

  // 【補足】ポインターで開いたポップオーバーでも、内部にフォーカスがある状態で閉じたらトリガーボタンへフォーカスを戻すこと。
  it('restores focus to the trigger when a pointer-opened switcher closes with focus inside', async () => {
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher?.dataset.state).toBe('open');
    const searchButton = switcher!.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.focus();
    });
    expect(document.activeElement).toBe(searchButton);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    // Radix dispatches the close-time focus restoration from a 0ms timer.
    // Radix は閉じたときのフォーカス復元を 0ms タイマーから実行する（そのためタイマーを進める必要がある）。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const closed = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(closed === null || closed.dataset.state === 'closed').toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  // 【補足】切り替えポップオーバー内で名前変更の入力中に外側をクリックして閉じたら、名前変更をキャンセルする（保存しない）こと。
  it('cancels an in-flight rename when the collapsed switcher is dismissed', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(true);
    await flushSidebar();

    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();

    const switcher = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(switcher).not.toBeNull();
    const moreActions = Array.from(
      switcher!.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      ),
    ).find((button) =>
      button
        .closest<HTMLElement>('[role="button"]')
        ?.textContent?.includes('API review'),
    );
    expect(moreActions).not.toBeNull();
    act(() => {
      moreActions!.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    await flushSidebar();

    const renameItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Rename'));
    expect(renameItem).toBeDefined();
    act(() => {
      click(renameItem!, true);
    });
    await flushSidebar();

    const input = switcher!.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'xy');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // An outside pointer press dismisses the popover; the focused input
    // unmounts without a blur event, so the dismissal itself must cancel
    // the rename.
    // Radix re-registers its document pointerdown listener through a 0ms
    // timer whenever the dismissable-layer stack changes (the session menu
    // above just unmounted); let it settle before the outside interaction.
    // 外側でのポインター押下でポップオーバーが閉じる。フォーカス中の入力欄は blur イベントなしで
    // アンマウントされるため、閉じる操作そのものが名前変更をキャンセルしなければならない。
    // Radix は dismissable layer（閉じられるレイヤー）のスタックが変わるたびに、document の pointerdown
    // リスナーを 0ms タイマーで登録し直す（直前にセッションメニューがアンマウントされたばかり）。
    // 外側の操作の前にそれを落ち着かせる。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      click(document.body, true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-collapsed-session-switcher]'),
    ).toBeNull();

    act(() => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true }),
      );
    });
    await flushSidebar();
    const reopened = document.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-switcher]',
    );
    expect(reopened).not.toBeNull();
    expect(reopened!.querySelector('input')).toBeNull();
  });

  // 【補足】利用可能な操作が無い行には、操作ボタンのオーバーレイ要素自体を描画しないこと。
  it('does not render the actions overlay when a row has no available actions', async () => {
    renderSidebar(false, { sessionActions: { items: ['details'] } });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    expect(row!.querySelector(`.${sidebarStyles.sessionActions}`)).toBeNull();
  });

  // 【補足】セッション行をダブルクリックすると名前変更の入力欄が開くこと。
  it('opens the rename editor on double-click', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(false);
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: API review"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】StrictMode（開発時に effect を二重実行する）でも、名前変更の入力欄が誤って閉じずに表示されたままであること。
  it('keeps the rename editor mounted under the StrictMode effect replay', async () => {
    connection.sessionId = 'session-a';
    renderSidebar(false, { strict: true });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('API review'));
    expect(row).not.toBeUndefined();
    act(() => {
      row!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Rename: API review"]',
      ),
    ).not.toBeNull();
  });
  // 【補足】レール表示で折りたたみ中に Home ボタンへマウスを載せると、展開もページ遷移もせずに Home 列全体（折りたたみ状態も保持）をプレビュー表示すること。
  it('previews the complete Home column without expanding or navigating', async () => {
    const onCollapsedChange = vi.fn();
    const onOpenHome = vi.fn();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const column = container.querySelector<HTMLElement>(
      '[data-web-shell-home-column]',
    )!;
    const section = groupHeader('Backend');
    act(() => click(section));
    expect(section.getAttribute('aria-expanded')).toBe('false');
    renderSidebar(true, { layout: 'rail', onCollapsedChange, onOpenHome });
    await flushSidebar();
    expect(column.hidden).toBe(true);
    expect(groupHeader('Backend')).toBe(section);
    const home = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => home.dispatchEvent(hover));
    await flushSidebar();
    const preview = document.querySelector('[data-web-shell-home-popover]');
    expect(preview).not.toBeNull();
    expect(preview!.textContent).toContain('Qwen Code');
    expect(preview!.textContent).toContain('New session');
    expect(preview!.textContent).toContain('Release notes');
    expect(
      document.querySelectorAll('[data-web-shell-home-column]'),
    ).toHaveLength(1);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(onOpenHome).not.toHaveBeenCalled();
    expect(onCollapsedChange).not.toHaveBeenCalled();
    act(() => click(home));
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
    expect(onOpenHome).toHaveBeenCalledOnce();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    expect(
      container.querySelector<HTMLElement>('[data-web-shell-home-column]')!
        .hidden,
    ).toBe(false);
    expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();
    expect(groupHeader('Backend').getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】Channels/Live ページを選択したまま、Home 列をプレビュー表示できること。
  it.each(['channels', 'live'])(
    'previews Home while %s stays selected',
    async (activePage) => {
      const onOpenHome = vi.fn();
      const capabilities = {
        ...organizationCapabilities,
        features: [
          ...organizationCapabilities.features,
          'session_source_metadata',
        ],
      };
      connection.capabilities = capabilities;
      workspace.capabilities = capabilities;
      renderSidebar(true, {
        layout: 'rail',
        activePage,
        showLive: true,
        onOpenLive: vi.fn(),
        onOpenHome,
      });
      await flushSidebar();
      expect(
        container
          .querySelector('[data-web-shell-sidebar-section]')
          ?.getAttribute('data-web-shell-sidebar-section'),
      ).toBe(activePage);
      const home = container.querySelector('[data-web-shell-home-trigger]')!;
      const hover = new PointerEvent('pointerover', { bubbles: true });
      Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
      act(() => home.dispatchEvent(hover));
      await flushSidebar();
      expect(
        document.querySelector(
          '[data-web-shell-home-popover] [data-web-shell-sidebar-section="home"]',
        ),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-web-shell-home-popover]')!.textContent,
      ).toContain('New session');
      expect(
        container
          .querySelector('button[aria-current="page"]')
          ?.getAttribute('aria-label'),
      ).toBe(activePage === 'live' ? 'Live' : 'Channels');
      expect(onOpenHome).not.toHaveBeenCalled();
      renderSidebar(false, { layout: 'single' });
      await flushSidebar();
      expect(
        document.querySelector('[data-web-shell-home-popover]'),
      ).toBeNull();
    },
  );

  // 【補足】Home 列が隠れている間は、機能ページ（設定など）のナビゲーションの選択状態を保つこと。
  it('keeps functional navigation selected while Home is hidden', async () => {
    const onCollapsedChange = vi.fn();
    renderSidebar(true, {
      layout: 'rail',
      activePage: 'settings',
      onCollapsedChange,
    });
    await flushSidebar();
    expect(
      container.querySelector<HTMLElement>('[data-web-shell-home-column]')!
        .hidden,
    ).toBe(true);
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    expect(
      document
        .querySelector('button[aria-label="Settings"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
    click(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Expand"]',
      )!,
    );
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
  });
});

// 【補足】レール（左端のアイコン列）からのナビゲーションと、サイドバー幅のドラッグ変更・保存の検証。
describe('WebShellSidebar rail navigation', () => {
  // 【補足】レールから機能ページを開いても、保存済みの折りたたみ設定を変更しないこと。
  it('keeps the persisted collapse when opening a functional page from the rail', async () => {
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    const settings = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Settings"]',
    );
    expect(settings).not.toBeNull();
    act(() => click(settings!));
    await flushSidebar();

    // A functional page keeps the column hidden regardless, so the user's
    // persisted collapse preference must survive the navigation.
    // 機能ページはいずれにせよ列を隠すので、ユーザーが保存した折りたたみ設定はこの遷移で失われてはならない。
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  // 【補足】Live に切り替えたらセッション検索を閉じ、Home に戻っても自動で開き直さないこと。
  it('closes session search when switching to Live without reopening it on Home', async () => {
    renderSidebar(false, {
      layout: 'rail',
      activePage: 'home',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();

    const searchToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchToggle).not.toBeNull();
    act(() => click(searchToggle!));
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    );
    expect(input).not.toBeNull();

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'live',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();
    expect(
      document.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();

    renderSidebar(false, {
      layout: 'rail',
      activePage: 'home',
      showLive: true,
      onOpenLive: () => {},
    });
    await flushSidebar();
    expect(
      document.querySelector('input[aria-label="Search sessions"]'),
    ).toBeNull();
    expect(document.activeElement).not.toBe(input);
  });

  // 【補足】レールの Channels 項目をクリックすると、折りたたまれていた列を展開して表示すること。
  it('restores the column from the Channels rail entry', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_source_metadata'],
    };
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
  });

  // 【補足】Channels が列を持たない（全画面ページを開く）場合は、クリックしても保存済みの折りたたみ設定を変えないこと。
  it('keeps the persisted collapse when Channels has no column to restore', async () => {
    // Without the session_source_metadata capability the Channels rail entry
    // opens a full page, not a column, so its click must leave the persisted
    // collapse preference untouched.
    // session_source_metadata 機能が無い場合、レールの Channels 項目は列ではなく全画面ページを開く。
    // そのためクリックしても保存済みの折りたたみ設定は変えてはならない。
    const onCollapsedChange = vi.fn();
    renderSidebar(true, { layout: 'rail', onCollapsedChange });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  // 【補足】モバイルのドロワー内でレール項目をタップしても、デスクトップ用の折りたたみ設定を保存しないこと。
  it('does not persist the expansion when the rail entry is tapped in the mobile drawer', async () => {
    // The drawer forces the effective collapsed state false, so a tap that
    // only navigates must not write the desktop collapse preference.
    // ドロワーでは実効的な折りたたみ状態が強制的に false になるので、遷移するだけのタップで
    // デスクトップ用の折りたたみ設定を書き込んではならない。
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization', 'session_source_metadata'],
    };
    const onCollapsedChange = vi.fn();
    renderSidebar(false, {
      layout: 'rail',
      mobileOpen: true,
      onCollapsedChange,
    });
    await flushSidebar();

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Channels"]',
        )!,
      ),
    );
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  // 【補足】レール表示がレイアウト変更でアンマウントされたら、そこから開いていた More ポップオーバーも閉じること（幽霊メニューを残さない）。
  it('closes the rail More popover when the rail unmounts under it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="More"]',
        )!,
      ),
    );
    await flushSidebar();
    expect(
      document.querySelector('[data-web-shell-sidebar-more]'),
    ).not.toBeNull();

    // The rail subtree owns the popover; a layout change unmounts its
    // owner, so the round trip must not leave a phantom menu behind.
    // ポップオーバーはレールのサブツリーが所有している。レイアウト変更でその所有者がアンマウントされるので、
    // 行って戻ってきたときに幽霊のようなメニューを残してはならない。
    renderSidebar(false, { layout: 'single' });
    await flushSidebar();
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    expect(document.querySelector('[data-web-shell-sidebar-more]')).toBeNull();
  });

  // 【補足】ドラッグでサイドバーを折りたたんだとき、測定幅ではなく state に保持している保存幅を復元用に使うこと。
  it('restores the persisted width from state when a drag collapses the sidebar', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    const onCollapsedChange = vi.fn();
    renderSidebar(false, { layout: 'rail', onCollapsedChange });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    // A mid-animation or container-capped measurement: the rect is narrower
    // than the stored preference.
    // アニメーション途中、またはコンテナによる上限で縮んだ測定値。要素の矩形（rect）は保存済みの幅より狭い。
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 350,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 50, pointerId: 1 }),
      );
    });

    expect(onCollapsedChange).toHaveBeenCalledWith(true);
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
  });

  // 【補足】ドラッグで保存する幅は、コンテナ幅の半分を超えないこと（CSS の上限と揃える）。
  it('never persists a drag width beyond half the container', async () => {
    renderSidebar(false, { layout: 'rail', containerWidth: 800 });
    await flushSidebar();
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 700, pointerId: 1 }),
      );
    });

    // The CSS caps the rendered width at container/2, so the persisted value
    // must not record a width the user never saw.
    // CSS が描画幅をコンテナの半分に制限しているので、保存値にユーザーが一度も見ていない幅を記録してはならない。
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('400');
  });

  // 【補足】上限に当たって端が動かないドラッグでは、より広い保存幅をそのまま維持すること。
  it('keeps the wider stored width when a capped drag cannot move the edge', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    // The CSS caps the rendered width at half the container, so the measured
    // rect is narrower than the stored preference.
    // CSS が描画幅をコンテナの半分に制限しているので、測定した矩形は保存済みの幅より狭い。
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 302, pointerId: 1 }),
      );
    });

    // The 2px displacement lands past the container cap, so the edge never
    // moved: persisting the capped width here would let a temporarily narrow
    // host shrink the user's wider preference.
    // 2px の移動はコンテナの上限を超えた位置に落ちるので、端は実際には動いていない。ここで上限幅を保存すると、
    // 一時的に狭いホストのせいでユーザーの広い設定幅が縮んでしまう。
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });

  // 【補足】上限に当たった状態で左へ少しだけ動かしたドラッグは、上限幅ではなく保存幅からの差分として保存すること。
  it('maps a capped leftward jitter onto the stored width', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 298, pointerId: 1 }),
      );
    });

    // The cap binds at drag start, so the rendered edge cannot follow the
    // pointer and a rect-based delta is container-scoped: a 2px leftward
    // jitter must store 420 - 2, not the capped 298.
    // 上限はドラッグ開始時点で効いているので、描画上の端はポインターに追従できず、矩形ベースの差分は
    // コンテナ基準になってしまう。2px 左へのぶれ（jitter）は、上限の 298 ではなく 420 - 2 を保存すべき。
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('418');
  });

  // 【補足】レールがアンマウントされたら、表示中のツールチップ（ヒント）も消すこと。
  it('drops the rail tooltip when the rail unmounts under it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const home = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    // The nav's hover handler ignores synthetic mouse events, so this must
    // carry pointerType 'mouse' or the hint is never set — and the harness
    // aliases PointerEvent to MouseEvent, which drops that property.
    // ナビゲーションのホバー処理は合成マウスイベントを無視するので、pointerType 'mouse' を持たせないと
    // ヒントが設定されない。また、テストハーネスは PointerEvent を MouseEvent の別名にしているため、
    // そのプロパティは落ちてしまう（そこで defineProperty で明示的に付けている）。
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      home.dispatchEvent(hover);
    });
    await flushSidebar();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Home',
    );
    expect(document.querySelector('[data-web-shell-home-popover]')).toBeNull();

    renderSidebar(false, { layout: 'single' });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).toBeNull();

    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    // A removed element fires neither pointerout nor blur, so without an
    // explicit clear the Popover remounts already-open against the detached
    // button and paints the previous icon's label at the viewport origin.
    // 取り除かれた要素は pointerout も blur も発火しないので、明示的にクリアしないと Popover が切り離された
    // ボタンを基準に開いた状態で再マウントされ、前のアイコンのラベルを画面の原点（左上）に描いてしまう。
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  // 【補足】ドラッグを開始位置に戻して離した場合は何も変えず、保存幅を維持すること。
  it('restores the state width when a drag returns to its start', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 400, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 300, pointerId: 1 }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 300, pointerId: 1 }),
      );
    });

    // Starting a drag and letting go where it began changes nothing: the
    // state width returns to the stored preference, which stays untouched.
    // ドラッグを開始して開始位置で離しても何も変わらない。state の幅は保存済みの設定値に戻り、
    // 保存値はそのまま変更されない。
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });

  // 【補足】最小幅より小さくドラッグしている間は、描画幅をレールの最小幅に留めること。
  it('keeps the rendered width at the rail minimum while dragging below it', async () => {
    renderSidebar(false, { layout: 'rail' });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '356px',
    );
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '276px',
    );
    act(() => {
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 200, pointerId: 1 }),
      );
    });
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('276');
  });

  // 【補足】リサイズハンドルをクリックしただけ（移動量 0）では保存幅を変えないこと。
  it('keeps the stored width when the resize handle is only clicked', async () => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
    renderSidebar(false, { layout: 'rail', containerWidth: 600 });
    await flushSidebar();
    const sidebar = container.querySelector<HTMLElement>('aside')!;
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
    // The CSS caps the rendered width at half the container, so the measured
    // rect is narrower than the stored preference.
    // CSS が描画幅をコンテナの半分に制限しているので、測定した矩形は保存済みの幅より狭い。
    vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue({
      width: 300,
    } as DOMRect);
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          clientX: 300,
          pointerId: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', { clientX: 300, pointerId: 1 }),
      );
    });

    // A zero-displacement press is a click, not a drag: nothing persists.
    // 移動量ゼロの押下はドラッグではなくクリックなので、何も保存しない。
    expect(
      window.localStorage.getItem('qwen-code-web-shell-sidebar-width'),
    ).toBe('420');
    expect(sidebar.style.getPropertyValue('--web-shell-sidebar-width')).toBe(
      '420px',
    );
  });
});

// 【補足】「Recent（最近のセッション）」セクションの検証。Project 一覧と同じ行コンポーネントを共有しつつ、
// 同じセッションが複数の一覧に出る場合の選択表示・保護・アーカイブ・新規作成時の選択を確認する。
describe('Recent sessions shared rows', () => {
  // 【補足】Recent 表示に必要な機能フラグ（整理・アーカイブ・ワークスペース修飾 REST・スタンドアロン）を有効にする。
  function enableRecentSessions() {
    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'session_organization',
        'session_archive',
        'workspace_qualified_rest_core',
        'standalone_sessions_v1',
      ],
    };
    connection.capabilities = capabilities;
    workspace.capabilities = capabilities;
  }

  // 【補足】Recent セクションは Project の後に、同じ行構造で表示し、操作はピン留めとアーカイブのみであること。
  it('renders after Project using the same row structure, with pin and archive only', async () => {
    enableRecentSessions();
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const originalRow = [
      ...container.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find(
      (row) => !recent.contains(row) && row.textContent?.includes('API review'),
    )!;
    const row = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    expect(originalRow).toBeDefined();
    expect(
      row.querySelector(`.${sidebarStyles.sessionTextInner}`)?.textContent,
    ).toBe('API review');
    expect(
      row.querySelector(`.${sidebarStyles.sessionMetaSlot}`),
    ).not.toBeNull();
    expect(
      [...row.querySelectorAll('button')].map((button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual(['Pin', 'Archive']);
    expect(row.textContent).not.toContain('project');
    expect(
      originalRow.compareDocumentPosition(recent) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    click(row.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!);
    await flushSidebar();
    expect(active.archiveSession).toHaveBeenCalledWith('session-a');
    workspaceActions.updateSessionOrganization.mockImplementationOnce(
      async () => {
        workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
          sessions: [{ ...active.sessions[0], isPinned: true }],
        });
      },
    );
    click(recent.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!);
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'session-a',
      { isPinned: true },
    );
    expect(loadSession).not.toHaveBeenCalled();
    expect(recent.textContent).not.toContain('API review');
  });

  // 【補足】Recent から artifactCount を持つセッションを開くとき、成果物数を onLoadSession に渡すこと。
  it('forwards the artifact count when opening a counted recent session', async () => {
    enableRecentSessions();
    active.sessions = [
      makeSession('session-a', {
        displayName: 'API review',
        artifactCount: 3,
      }),
    ];
    active.data = active.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const row = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    await act(async () => click(row));
    expect(loadSession).toHaveBeenCalledWith('session-a', '/tmp/project', 3);
  });

  // 【補足】ピン留め一覧にすでに含まれるセッションは、古い Recent 行として重複表示しないこと。
  it('hides a stale recent row when the pinned catalog already contains it', async () => {
    enableRecentSessions();
    pinned.sessions = [{ ...active.sessions[0], isPinned: true }];
    pinned.data = pinned.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).not.toContain('API review');
  });

  // 【補足】ピン留め解除後は、ポーリングを待たずにすぐ Recent を再取得すること。
  it('refreshes Recent immediately after unpinning without waiting for polling', async () => {
    enableRecentSessions();
    active.sessions = [
      makeSession('session-a', { displayName: 'Pinned chat', isPinned: true }),
    ];
    active.data = active.sessions;
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: active.sessions,
    });
    renderSidebar(false, { sessionActions: { inlineItems: ['pin'] } });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.textContent).not.toContain('Pinned chat');
    workspaceActions.updateSessionOrganization.mockImplementationOnce(
      async () => {
        active.sessions = [{ ...active.sessions[0], isPinned: false }];
        active.data = active.sessions;
        workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
          sessions: active.sessions,
        });
      },
    );
    click(container.querySelector<HTMLButtonElement>('[aria-label="Unpin"]')!);
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'session-a',
      { isPinned: false },
    );
    expect(recent.textContent).toContain('Pinned chat');
  });

  // 【補足】同じセッションが複数の一覧（Project と Recent）に表示されていても、クリックした側の行だけを選択表示にし、実際の現在セッションは保護（削除・アーカイブ不可）したままにすること。
  it.each(['/tmp/project', undefined])(
    'highlights only the clicked list copy with workspace %s while protecting the actual current session',
    async (workspaceCwd) => {
      enableRecentSessions();
      active.sessions = [{ ...active.sessions[0], workspaceCwd }];
      active.data = active.sessions;
      connection.sessionId = 'session-a';
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const rows = [
        ...container.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ];
      const original = rows.find(
        (row) =>
          !recent.contains(row) && row.textContent?.includes('API review'),
      )!;
      const copy = recent.querySelector<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      )!;
      click(copy);
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      expect(original.hasAttribute('aria-current')).toBe(false);
      renderSidebar(false, { currentSessionActive: false });
      await flushSidebar();
      expect(copy.hasAttribute('aria-current')).toBe(false);
      expect(original.hasAttribute('aria-current')).toBe(false);
      expect(
        copy.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!
          .disabled,
      ).toBe(true);
      renderSidebar(false, { currentSessionActive: true });
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      expect(original.hasAttribute('aria-current')).toBe(false);
      click(original);
      await flushSidebar();
      expect(original.getAttribute('aria-current')).toBe('page');
      expect(copy.hasAttribute('aria-current')).toBe(false);
      expect(
        copy.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!
          .disabled,
      ).toBe(true);
      expect(loadSession).not.toHaveBeenCalled();
    },
  );

  // 【補足】スタンドアロン（ワークスペース外）セッションの選択表示を一覧間で移しても、現在のセッションを再度読み込み直さないこと。
  it('moves standalone selection across copies without restoring the current session again', async () => {
    enableRecentSessions();
    connection.sessionId = 'standalone-chat';
    connection.sessionContext = { kind: 'standalone' };
    const summary = makeSession('standalone-chat', {
      workspaceCwd: '/conversations',
      sourceType: 'standalone',
      displayName: 'Standalone title',
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [summary],
    });
    const onLoadStandaloneSession = vi.fn();
    const onSelectCurrentSession = vi.fn();
    renderSidebar(false, {
      onLoadStandaloneSession,
      onSelectCurrentSession,
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const copy = recent.querySelector<HTMLElement>(
      `div.${sidebarStyles.sessionRow}`,
    )!;
    click(copy);
    await flushSidebar();
    expect(copy.getAttribute('aria-current')).toBe('page');
    const original = container
      .querySelector('[data-testid="standalone-active-group"]')!
      .querySelector<HTMLElement>(`div.${sidebarStyles.sessionRow}`)!;
    click(original);
    await flushSidebar();
    expect(original.getAttribute('aria-current')).toBe('page');
    expect(copy.hasAttribute('aria-current')).toBe(false);
    expect(onLoadStandaloneSession).not.toHaveBeenCalled();
    expect(onSelectCurrentSession).toHaveBeenCalledTimes(2);
  });

  // 【補足】Recent から新規作成したセッションが一覧に現れたら、その行を選択状態にすること（スタンドアロン/通常の両方）。
  it.each([false, true])(
    'selects the newly created Recent row (standalone=%s)',
    async (standalone) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      connection.sessionContext = standalone
        ? { kind: 'standalone' }
        : undefined;
      const createdSession = makeSession('created-chat', {
        displayName: 'Created chat',
        workspaceCwd: standalone ? '/conversations' : '/tmp/project',
        sourceType: standalone ? 'standalone' : 'default',
      });
      const onNewSession = vi.fn(() => {
        connection.sessionId = null;
        return true;
      });
      renderSidebar(false, {
        onNewSession,
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      });
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const create = recent.querySelector<HTMLButtonElement>(
        '[aria-label="New session"]',
      )!;
      click(create);
      await flushSidebar();
      expect(onNewSession).toHaveBeenCalledWith(undefined);
      connection.sessionId = 'created-chat';
      (standalone
        ? workspace.client.listStandaloneSessionsPage
        : workspace.client.listWorkspaceSessionsPage
      ).mockResolvedValue({
        sessions: [createdSession],
      });
      renderSidebar(false, {
        onNewSession,
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      });
      await flushSidebar();
      const row = recent.querySelector('[aria-current="page"]');
      expect(row?.textContent).toContain('Created chat');
    },
  );

  // 【補足】接続中は一覧取得を待機し、セッション復元が失敗したら一覧取得を再開すること（読み込み失敗で一覧が空のまま止まらないように）。
  it('resumes the catalog when session loading fails while still connecting', async () => {
    enableRecentSessions();
    connection.status = 'connecting';
    connection.sessionId = 'session-a';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [active.sessions[0]],
    });
    renderSidebar();
    await flushSidebar();
    expect(workspace.client.listWorkspaceSessionsPage).not.toHaveBeenCalled();
    connection.error = new Error('restore failed');
    renderSidebar();
    await flushSidebar();
    expect(workspace.client.listWorkspaceSessionsPage).toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="recent-sessions"]')?.textContent,
    ).toContain('API review');
  });

  // 【補足】新規作成の下書きから、別セッションの復元（restore）や Managed への移動で離れたら、保留中の「作成した行を選択する」予約を解除すること。
  it.each(['restore', 'managed'])(
    'clears pending Recent creation when leaving the draft through %s',
    async (navigation) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      const onNewSession = vi.fn(() => {
        connection.sessionId = null;
        return true;
      });
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      click(
        recent.querySelector<HTMLButtonElement>('[aria-label="New session"]')!,
      );
      await flushSidebar();
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      if (navigation === 'restore') {
        connection.sessionId = 'session-b';
        connection.loadingTranscript = true;
      }
      renderSidebar(false, {
        onNewSession,
        currentSessionActive: navigation !== 'managed',
      });
      await flushSidebar();
      connection.sessionId = 'session-b';
      connection.loadingTranscript = false;
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [makeSession('session-b', { displayName: 'Restored chat' })],
      });
      renderSidebar(false, { onNewSession });
      await flushSidebar();
      expect(recent.textContent).toContain('Restored chat');
      expect(recent.querySelector('[aria-current="page"]')).toBeNull();
    },
  );

  // 【補足】Recent の折りたたみやピン留めの後も、見えている行の選択表示を復元すること。
  it.each(['collapse', 'pin'])(
    'restores a visible selection after Recent %s',
    async (action) => {
      enableRecentSessions();
      connection.sessionId = 'session-a';
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const copy = recent.querySelector<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      )!;
      click(copy);
      await flushSidebar();
      expect(copy.getAttribute('aria-current')).toBe('page');
      if (action === 'collapse') {
        click(
          recent.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
        );
      } else {
        pinned.sessions = [{ ...active.sessions[0], isPinned: true }];
        pinned.data = pinned.sessions;
        renderSidebar();
      }
      await flushSidebar();
      expect(
        recent.querySelector(`div.${sidebarStyles.sessionRow}`),
      ).toBeNull();
      const originals = [
        ...container.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ].filter(
        (row) =>
          !recent.contains(row) && row.textContent?.includes('API review'),
      );
      expect(originals.length).toBeGreaterThan(0);
      expect(
        originals.some((row) => row.getAttribute('aria-current') === 'page'),
      ).toBe(true);
    },
  );

  // 【補足】sessionActions の items に archive が含まれない設定では、スタンドアロン Recent 行のアーカイブを出さないこと。
  it('prevents standalone Recent archive when items excludes archive', async () => {
    enableRecentSessions();
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        makeSession('standalone-chat', {
          sourceType: 'standalone',
          displayName: 'Independent chat',
        }),
      ],
    });
    workspace.client.archiveStandaloneSessions.mockResolvedValue({
      archived: ['standalone-chat'],
      alreadyArchived: [],
      errors: [],
    });
    renderSidebar(false, {
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['details'] },
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    expect(recent.textContent).toContain('Independent chat');
    const archive = recent.querySelector<HTMLButtonElement>(
      '[aria-label="Archive"]',
    );
    if (archive && !archive.disabled) click(archive);
    await flushSidebar();
    expect(workspace.client.archiveStandaloneSessions).not.toHaveBeenCalled();
  });
  // 【補足】新規作成がキャンセルされた（onNewSession が false を返す）場合、保留中の選択予約を残さないこと。
  it('does not leave a pending Recent selection when creation is cancelled', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-a';
    const onNewSession = vi.fn(() => false);
    renderSidebar(false, { onNewSession });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    click(
      recent.querySelector<HTMLButtonElement>('[aria-label="New session"]')!,
    );
    await flushSidebar();
    connection.sessionId = 'session-b';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [makeSession('session-b')],
    });
    renderSidebar(false, { onNewSession });
    await flushSidebar();
    expect(recent.querySelector('[aria-current="page"]')).toBeNull();
  });

  // 【補足】ワークスペースに属さないセッションは専用のアーカイブ API（archiveStandaloneSessions）でアーカイブし、両方の一覧を再取得すること。
  it('archives no-workspace sessions through their own endpoint and refreshes both lists', async () => {
    enableRecentSessions();
    const standalone = makeSession('standalone-chat', {
      sourceType: 'standalone',
      displayName: 'Independent chat',
    });
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [standalone],
    });
    workspace.client.archiveStandaloneSessions.mockImplementation(async () => {
      workspace.client.listStandaloneSessionsPage.mockResolvedValue({
        sessions: [],
      });
      return { archived: ['standalone-chat'], alreadyArchived: [], errors: [] };
    });
    renderSidebar(false, {
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const pin = recent.querySelector<HTMLButtonElement>('[aria-label="Pin"]')!;
    expect(pin.disabled).toBe(true);
    expect(pin.title).toContain('not supported');
    click(recent.querySelector<HTMLButtonElement>('[aria-label="Archive"]')!);
    await flushSidebar();
    expect(workspace.client.archiveStandaloneSessions).toHaveBeenCalledWith([
      'standalone-chat',
    ]);
    expect(recent.textContent).not.toContain('Independent chat');
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(active.archiveSession).not.toHaveBeenCalled();
  });

  // 【補足】セッション/グループの操作メニューを開いている間は、ホバー時の詳細表示（ツールチップ）を抑止すること。
  it.each(['session', 'group'] as const)(
    'suppresses hover details while the %s menu is open',
    async (kind) => {
      if (kind === 'session') {
        vi.spyOn(window, 'matchMedia').mockImplementation(
          (query) =>
            ({
              matches: query === TOUCH_COMPOSER_QUERY,
              addEventListener: () => {},
              removeEventListener: () => {},
            }) as unknown as MediaQueryList,
        );
      }
      enableRecentSessions();
      if (kind === 'group') {
        connection.capabilities = {
          ...organizationCapabilities,
          features: [
            ...organizationCapabilities.features,
            'workspace_qualified_rest_core',
          ],
          workspaces: [
            {
              id: 'primary',
              cwd: '/tmp/project',
              primary: true,
              trusted: true,
            },
            {
              id: 'untrusted-secondary',
              cwd: '/tmp/second',
              primary: false,
              trusted: false,
            },
          ],
        };
        workspace.capabilities = connection.capabilities;
        const baseWorkspaceClient =
          workspace.client.workspaceByCwd('/tmp/project');
        workspace.client.workspaceByCwd.mockImplementation((cwd) => {
          const client = {
            ...baseWorkspaceClient,
            workspaceGit: vi.fn().mockResolvedValue({
              v: 2,
              workspaceCwd: cwd,
              branch: 'main',
            }),
          };
          if (cwd !== '/tmp/second') return client;
          return {
            ...client,
            listWorkspaceSessions: vi.fn().mockResolvedValue([
              makeSession('readonly-hover', {
                displayName: 'Read-only hover',
                workspaceCwd: '/tmp/second',
              }),
            ]),
          };
        });
      }
      workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
        sessions: [active.sessions[0]],
      });
      renderSidebar();
      await flushSidebar();
      const recent = container.querySelector(
        '[data-testid="recent-sessions"]',
      )!;
      const hover = async (element: HTMLElement) => {
        await act(async () => {
          element.dispatchEvent(new Event('pointerover', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 350));
        });
      };
      // Coarse Recent offers Pin/Archive; Group lives on the canonical row.
      // タッチ（粗いポインター）の Recent ではピン留め/アーカイブを提供し、グループ設定は正規の行（Project 側）にある。
      const row =
        kind === 'session'
          ? recent.querySelector<HTMLElement>(
              `div.${sidebarStyles.sessionRow}`,
            )!
          : [
              ...container.querySelectorAll<HTMLElement>(
                `div.${sidebarStyles.sessionRow}`,
              ),
            ].find(
              (candidate) =>
                !recent.contains(candidate) &&
                candidate.textContent?.includes('API review'),
            )!;
      const otherHoverTargets =
        kind === 'group'
          ? [
              container.querySelector<HTMLElement>('[role="note"]')!,
              container.querySelector<HTMLElement>(
                '[data-sidebar-workspace="/tmp/project"] button[aria-expanded]',
              )!,
            ]
          : [];
      const more = row.querySelector<HTMLButtonElement>(
        '[aria-label="More actions"]',
      )!;
      await hover(row);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      for (const target of otherHoverTargets) {
        await hover(target);
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      }
      await act(async () => {
        click(more, true);
        await flushSidebar();
      });
      if (kind === 'group') {
        const groupItem = [
          ...document.body.querySelectorAll<HTMLElement>(
            '[data-slot="dropdown-menu-content"] [role="menuitem"]',
          ),
        ].find((item) => item.textContent === 'Group')!;
        await act(async () => {
          click(groupItem, true);
          await flushSidebar();
        });
      }
      const menu =
        kind === 'group'
          ? document.body.querySelector<HTMLElement>(
              '[data-web-shell-session-group-menu]',
            )
          : document.body.querySelector<HTMLElement>(
              '[data-web-shell-session-action-sheet]',
            );
      expect(menu).not.toBeNull();
      if (kind === 'group') {
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      await act(async () => {
        row.dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).toBeNull();
      if (kind === 'group') {
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      for (const target of otherHoverTargets) {
        await hover(target);
        expect(
          document.querySelector('[data-web-shell-session-details-content]'),
        ).toBeNull();
        expect(menu!.contains(document.activeElement)).toBe(true);
      }
      await act(async () => {
        const escapeTarget = kind === 'group' ? document.activeElement : menu!;
        escapeTarget?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await flushSidebar();
      });
      expect(document.body.contains(menu!)).toBe(false);
      await hover(row);
      expect(
        document.querySelector('[data-web-shell-session-details-content]'),
      ).not.toBeNull();
    },
  );

  // 【補足】現在のセッションや実行中のセッションはアーカイブを無効にし、標準のホバー詳細を表示すること。
  it('disables archive for current and running sessions and provides the standard hover details', async () => {
    enableRecentSessions();
    connection.sessionId = 'session-a';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        active.sessions[0],
        makeSession('running-chat', { hasActivePrompt: true }),
      ],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const archiveButtons = [
      ...recent.querySelectorAll<HTMLButtonElement>('[aria-label="Archive"]'),
    ];
    expect(archiveButtons).toHaveLength(2);
    expect(archiveButtons.every((button) => button.disabled)).toBe(true);
    const row = [
      ...recent.querySelectorAll<HTMLElement>(
        `div.${sidebarStyles.sessionRow}`,
      ),
    ].find((element) => element.textContent?.includes('API review'))!;
    await act(async () => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'session-a',
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'API review',
    );
  });

  // 【補足】バックグラウンド処理だけが動いている Recent 行はアーカイブを無効にし、アイドルの行は有効であること。
  it('disables archive for a background-only recent row but not for an idle one', async () => {
    enableRecentSessions();
    connection.sessionId = 'some-other-session';
    workspace.client.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        makeSession('idle-recent', { displayName: 'Idle recent' }),
        makeSession('background-recent', {
          displayName: 'Background recent',
          hasRunningBackgroundTasks: true,
          activeWorkState: 'idle',
        }),
      ],
    });
    renderSidebar();
    await flushSidebar();
    const recent = container.querySelector('[data-testid="recent-sessions"]')!;
    const archiveFor = (label: string) =>
      [
        ...recent.querySelectorAll<HTMLElement>(
          `div.${sidebarStyles.sessionRow}`,
        ),
      ]
        .find((row) => row.textContent?.includes(label))!
        .querySelector<HTMLButtonElement>('[aria-label="Archive"]')!;
    // The idle control keeps this from passing merely because every archive
    // button in the list happens to be disabled.
    // アイドル行での確認（対照群）により、「一覧のアーカイブボタンがたまたま全部無効だった」
    // だけで通ってしまうことを防ぐ。
    expect(archiveFor('Idle recent').disabled).toBe(false);
    expect(archiveFor('Background recent').disabled).toBe(true);
  });
});
