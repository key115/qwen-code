// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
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
import { TOUCH_COMPOSER_QUERY } from '../../hooks/useIsTouchComposer';
import { WebShellPortalRootContext } from '../../portalRoot';

// 【補足】このファイルの役割: Web Shell サイドバー（WebShellSidebar.tsx）のセッション「ピン留め」まわりを
// 中心とした大きめの結合テスト。主な describe:
//   1. session pinning (issue #9465): Pinned セクションの並び順（ピン留め時刻順）、楽観的更新（optimistic update:
//      サーバー応答を待たずに UI へ反映）と失敗時のロールバック、カタログ再取得とのすれ違い（race）で
//      行が重複・消失・復活しないこと
//   2. ポータル/Shadow DOM 内のメニューを閉じたときのフォーカス復帰
//   3. pinned group members (issue #10391): ピン留めされたグループ所属セッションがグループ欄から消えないこと、
//      2 か所に描画される行で名前変更フォームが 1 つしかマウントされないこと
//   4. content-search ghosts: 会話内容検索でサイドバーに無いセッション（ghost）がヒットした場合の表示
//   5. PR badge rows: PR バッジ付きの行のボタン領域幅
//   6. session tree: 派生セッション（親子関係）の折りたたみ表示
// 「pinned ページ」と「all（active）ページ」はデーモンのセッション一覧 API の 2 種類の取得結果で、
// ピン留め行は両方に含まれ得る。サイドバーはこれらを合成して Pinned セクションと通常一覧を描く。
//
// 【補足】mocks は共通ハーネス（test/sidebarHarness.ts）の共有モック。active / pinned / archived が
// それぞれ「全セッション」「ピン留め」「アーカイブ済み」ページの取得結果を表し、各テストが書き換える。
const mocks = createSidebarMocks({
  colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  searchWorkspaceSessions: true,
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

// 【補足】デーモン接続系フックはハーネスのモックに委譲する（mocks はアロー関数で遅延参照。vi.mock の巻き上げ対策）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    // Emulates SessionCatalogStore.applySessionPinToggle on the fixtures:
    // the pinned page gains or loses the row, the all-sessions page patches
    // it in place, unloaded pages stay untouched.
    // 本物の SessionCatalogStore.applySessionPinToggle（セッションカタログのストアがピン切替を
    // 各ページへ反映する処理）をテスト用データ上で再現する: pinned ページは行が増減し、
    // 全セッション（all-sessions）ページは該当行をその場で書き換え、未読込のページ（data === undefined）は触らない。
    // 【補足】ピン留め時は pinnedAt（ピン留め時刻）を付け、解除時は削除する。
    toggleSessionPinned: (
      _workspaceCwd: string,
      session: DaemonSessionSummary,
      toggle: { pinned: boolean; pinnedAt?: string },
    ) => {
      const applyPinState = (
        row: DaemonSessionSummary,
      ): DaemonSessionSummary => {
        const next: DaemonSessionSummary = { ...row, isPinned: toggle.pinned };
        if (toggle.pinned) {
          if (toggle.pinnedAt !== undefined) next.pinnedAt = toggle.pinnedAt;
        } else {
          delete next.pinnedAt;
        }
        return next;
      };
      if (pinned.data !== undefined) {
        const present = pinned.sessions.some(
          (row) => row.sessionId === session.sessionId,
        );
        if (toggle.pinned) {
          pinned.sessions = present
            ? pinned.sessions.map((row) =>
                row.sessionId === session.sessionId ? applyPinState(row) : row,
              )
            : [...pinned.sessions, applyPinState(session)];
        } else if (present) {
          pinned.sessions = pinned.sessions.filter(
            (row) => row.sessionId !== session.sessionId,
          );
        }
        pinned.data = pinned.sessions;
      }
      if (
        active.data !== undefined &&
        active.sessions.some((row) => row.sessionId === session.sessionId)
      ) {
        active.sessions = active.sessions.map((row) =>
          row.sessionId === session.sessionId ? applyPinState(row) : row,
        );
        active.data = active.sessions;
      }
    },
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

// 【補足】ピン留め・グループなどの「セッション整理」機能だけを広告するデーモン構成（多くのテストの既定）。
const organizationCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['session_organization'],
};

let root: Root;
let container: HTMLDivElement;
let portalHostForCleanup: HTMLElement | undefined;

// 【補足】サイドバーを描画する。portalRoot でメニュー等のポータル先（Shadow DOM 内など）を、
// archivedSessionsTarget でアーカイブ一覧パネルの描画先を指定できる。行内アクションは既定でピン留めボタン。
function renderSidebar(
  props: {
    onError?: (error: unknown, message?: string) => void;
    sessionActions?: React.ComponentProps<
      typeof WebShellSidebar
    >['sessionActions'];
    portalRoot?: HTMLElement | null;
    archivedSessionsTarget?: HTMLElement | null;
  } = {},
): void {
  const onError = props.onError ?? (() => {});
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={props.portalRoot ?? null}>
        <I18nProvider language="en">
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={loadSession}
            onError={onError}
            archivedSessionsTarget={props.archivedSessionsTarget}
            sessionActions={props.sessionActions ?? { inlineItems: ['pin'] }}
          />
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

// 【補足】「Pinned」見出しのセクション内にあるセッション表示名を、表示順で返す。
// 見出しが無ければ（Pinned セクション非表示）空配列。
function pinnedListTitles(): string[] {
  const header = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
  ).find((button) => button.textContent?.includes('Pinned'));
  if (!header) return [];
  const section = header.closest('div');
  const list = section?.parentElement?.querySelector(
    '[class*="pinnedSessionList"]',
  );
  const scope = list ?? section?.parentElement;
  if (!scope) return [];
  return Array.from(
    scope.querySelectorAll('[data-web-shell-session-title]'),
  ).map((node) => node.textContent ?? '');
}

// 【補足】指定の表示名の行がサイドバー全体で何回描画されているか（重複・消失の検出用）。
function sessionTitleCount(displayName: string): number {
  return Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).filter((node) => node.textContent === displayName).length;
}

// 【補足】Display options → Workspace サブメニュー（ArrowRight で開く）からフィルターを選ぶ。
async function selectWorkspaceFilter(label: string): Promise<void> {
  const display = container.querySelector<HTMLElement>(
    'button[aria-label="Display options"]',
  );
  expect(display).not.toBeNull();
  await act(async () => click(display!, true));
  const workspaceTrigger = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Workspace'));
  expect(workspaceTrigger).toBeDefined();
  await act(async () => {
    workspaceTrigger!.focus();
    workspaceTrigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
  });
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ).find((item) => item.textContent === label);
  expect(option).toBeDefined();
  await act(async () => click(option!, true));
  await flushSidebar();
}

// 【補足】表示名の要素から親方向へ辿り、最初に見つかった Pin/Unpin ボタンを返す。
function findSessionPinButton(displayName: string): HTMLButtonElement {
  const titles = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).filter((node) => node.textContent === displayName);
  expect(titles.length).toBeGreaterThan(0);
  for (const title of titles) {
    let node: HTMLElement | null = title;
    while (node) {
      const pinButton = node.querySelector<HTMLButtonElement>(
        'button[aria-label="Pin"], button[aria-label="Unpin"]',
      );
      if (pinButton) return pinButton;
      node = node.parentElement;
    }
  }
  throw new Error(`No pin button found for ${displayName}`);
}

// 【補足】各テストの前に、セッション整理機能ありの構成・空の各ページ・成功を返すピン保存 API に戻す。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = organizationCapabilities;
  workspace.capabilities = organizationCapabilities;
  workspaceActions.updateSessionOrganization.mockReset();
  workspaceActions.updateSessionOrganization.mockResolvedValue({});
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
});

afterEach(() => {
  act(() => root.unmount());
  portalHostForCleanup?.remove();
  portalHostForCleanup = undefined;
  container.remove();
  window.localStorage.clear();
});

describe('WebShellSidebar session pinning (issue #9465)', () => {
  // 【補足】アーカイブ一覧パネル（archivedSessionsTarget に描画）の並び替え設定は、サイドバー本体の並び替えとは
  // 独立していることを検証する。手順:
  //   1. 2 ワークスペース構成で、セカンダリ（/tmp/other）のアーカイブ取得クエリの sortBy を
  //      useSessionCatalogQueries の呼び出し履歴から取り出す（初期値 'updatedAt'）
  //   2. サイドバーの Display options で「Last question」順にしても、アーカイブのクエリは 'updatedAt' のまま
  //   3. アーカイブパネル側のフィルター/並び替えで「Last question」を選ぶと 'lastUserPromptAt' に変わる
  it('carries the archived panel question sort into secondary archive queries independently of sidebar sort', async () => {
    connection.capabilities = {
      ...organizationCapabilities,
      features: [
        ...organizationCapabilities.features,
        'session_archive',
        'session_last_user_prompt_sort',
        'workspace_qualified_rest_core',
      ],
    };
    workspace.capabilities = {
      ...connection.capabilities,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'secondary', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    };
    const archivedTarget = document.createElement('div');
    document.body.appendChild(archivedTarget);
    try {
      renderSidebar({ archivedSessionsTarget: archivedTarget });
      await flushSidebar();
      const archiveQuery = () =>
        useSessionCatalogQueries.mock.calls
          .flatMap((call) => call[1])
          .filter(
            (query) =>
              query.workspaceCwd === '/tmp/other' &&
              query.options.archiveState === 'archived',
          )
          .at(-1);
      expect(archiveQuery()?.options.sortBy).toBe('updatedAt');
      await act(async () =>
        click(
          container.querySelector<HTMLElement>(
            'button[aria-label="Display options"]',
          )!,
          true,
        ),
      );
      const sortBy = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.startsWith('Sort by'));
      expect(sortBy).toBeDefined();
      await act(async () => {
        sortBy!.focus();
        sortBy!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      const choice = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((item) => item.textContent === 'Last question');
      expect(choice).toBeDefined();
      await act(async () => click(choice!, true));
      await flushSidebar();
      expect(archiveQuery()?.options.sortBy).toBe('updatedAt');

      const archiveTrigger = archivedTarget.querySelector<HTMLElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
      expect(archiveTrigger).not.toBeNull();
      await act(async () => click(archiveTrigger, true));
      const archiveChoice = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((item) => item.textContent === 'Last question');
      expect(archiveChoice).toBeDefined();
      await act(async () => click(archiveChoice!, true));
      await flushSidebar();
      expect(archiveQuery()?.options.sortBy).toBe('lastUserPromptAt');
    } finally {
      archivedTarget.remove();
    }
  });

  // 【補足】アクティビティ表示で「Mark all as read」した「完了したが未読」マーカーが、後から旧来の
  // セッション一覧（legacy catalog: active ページ）が同じ完了状態に追いついて再描画されても復活しないこと。
  // 手順: 実行中セッション → アクティビティ表示を開く → 完了（hasActivePrompt=false）で未読マーカーが出る →
  // 全既読 → active ページも完了状態に更新 → マーカーは出ないまま → 表示を閉じても出ない。
  // 既読化はローカル状態のみで、サーバーのセッション整理 API は呼ばない。
  it('does not restore cleared activity unread when the legacy catalog catches up', async () => {
    const running = makeSession('background', {
      displayName: 'Background result',
      hasActivePrompt: true,
      updatedAt: new Date().toISOString(),
    });
    const completed = { ...running, hasActivePrompt: false };
    const catalog = (session: DaemonSessionSummary) => {
      useSessionCatalogQueries.mockReturnValue([
        { loading: false, stale: false, page: { sessions: [session] } },
      ]);
    };
    active.sessions = [running];
    active.data = active.sessions;
    catalog(running);
    renderSidebar();
    await flushSidebar();
    await act(async () => {
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="View activity"]',
        )!,
      );
    });
    await flushSidebar();
    catalog(completed);
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
    await act(async () => {
      container
        .querySelector('button[aria-label="Activity options"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
    });
    const markRead = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'Mark all as read');
    expect(markRead).toBeDefined();
    await act(async () => click(markRead!));
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    active.sessions = [completed];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    await act(async () => {
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Close activity view"]',
        )!,
      );
    });
    expect(
      container.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(workspaceActions.updateSessionOrganization).not.toHaveBeenCalled();
  });

  it('orders the pinned section by pin time, not last activity', async () => {
    // The daemon returns the pinned page sorted by activity (updatedAt
    // descending): "recent" was active most recently but was pinned AFTER
    // "older". Pin-time order keeps "older" first and appends "recent".
    // デーモンは pinned ページを最終活動時刻（updatedAt 降順）で返す。"recent" は最も最近に活動したが、
    // ピン留めしたのは "older" より後。ピン留め時刻順なら "older" が先頭で、"recent" は後ろに付く。
    // 【補足】活動のたびにピン留め行の順番が入れ替わると、ユーザーが並べた位置が安定しないため。
    pinned.sessions = [
      makeSession('recent', {
        displayName: 'Recent activity',
        isPinned: true,
        pinnedAt: '2026-01-02T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        // pinned LAST, but with the NEWEST activity time
        // ピン留めは最後だが、活動時刻は最新
        updatedAt: '2026-01-05T00:00:00.000Z',
      }),
      makeSession('older', {
        displayName: 'Older activity',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        // pinned FIRST, but with the OLDEST activity time
        // ピン留めは最初だが、活動時刻は最古
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Older activity', 'Recent activity']);
  });

  it('orders pins without a usable pinnedAt deterministically by session ID', async () => {
    // Current daemons cannot emit a pinned row without pinnedAt, but the
    // comparator must still be deterministic for missing/invalid values:
    // such rows sort before timestamped pins, by sessionId — never by
    // activity time.
    // 現行のデーモンは pinnedAt の無いピン留め行を返さないが、比較関数は値の欠落・不正にも
    // 決定的（毎回同じ結果）でなければならない: そうした行は時刻付きのピンより前に、sessionId 順で並べる。
    // 活動時刻では決して並べない。
    pinned.sessions = [
      makeSession('b-legacy', {
        displayName: 'Legacy B',
        isPinned: true,
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      makeSession('c-timestamped-later', {
        displayName: 'Timestamped later',
        isPinned: true,
        pinnedAt: '2026-01-03T00:00:00.000Z',
      }),
      makeSession('a-legacy', {
        displayName: 'Legacy A',
        isPinned: true,
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      makeSession('d-invalid', {
        displayName: 'Invalid pinnedAt',
        isPinned: true,
        pinnedAt: 'not-a-date',
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
      makeSession('e-timestamped-earlier', {
        displayName: 'Timestamped earlier',
        isPinned: true,
        pinnedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual([
      'Legacy A',
      'Legacy B',
      'Invalid pinnedAt',
      'Timestamped earlier',
      'Timestamped later',
    ]);
  });

  // 【補足】楽観的ピン留め: 保存 API（updateSessionOrganization）が応答しない（永遠に pending の Promise）
  // 状態でも、Pin を押した直後に Pinned セクションへ移り、通常一覧から消えて 1 回だけ描画されること。
  it('reflects pinning immediately without waiting for the daemon RPC', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    // RPC stays in flight: the sidebar must still show the pinned state.
    // RPC（デーモンへの API 呼び出し）は応答待ちのまま。それでもサイドバーはピン留め状態を表示しなければならない。
    workspaceActions.updateSessionOrganization.mockReturnValue(
      new Promise(() => {}),
    );

    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();

    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'plain',
      { isPinned: true },
    );
    // Optimistically pinned: shown in the pinned section exactly once and
    // hidden from the unpinned list while the RPC is in flight.
    // 楽観的にピン留め済み: RPC 応答待ちの間、Pinned セクションにちょうど 1 回表示され、
    // ピン留めされていない一覧からは隠れる。
    expect(pinnedListTitles()).toEqual(['Plain session']);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】応答待ちの楽観的ピンがあるときにワークスペースフィルターを別のワークスペースに切り替えたら、
  // そのピン（元ワークスペースのセッション）は Pinned セクションから除外されること。
  it('filters an in-flight optimistic pin when the workspace changes', async () => {
    const workspaceCapabilities = {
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
    connection.capabilities = workspaceCapabilities;
    workspace.capabilities = workspaceCapabilities;
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockReturnValue(
      new Promise(() => {}),
    );
    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);
    await selectWorkspaceFilter('other');
    expect(pinnedListTitles()).toEqual([]);
  });

  // 【補足】楽観的に追加したピンは、既存のピン留め行より下（末尾）に置く（ピン留め時刻順と一致させる）。
  it('appends an optimistic pin below existing pinned sessions', async () => {
    pinned.sessions = [
      makeSession('existing', {
        displayName: 'Existing pin',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockReturnValue(
      new Promise(() => {}),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Existing pin', 'Plain session']);
  });

  // 【補足】楽観的ピン解除: 応答待ちでも Unpin 直後に Pinned セクションから消え、通常一覧に 1 回だけ戻ること。
  it('reflects unpinning immediately without waiting for the daemon RPC', async () => {
    // The daemon's "all" page carries pinned rows too, so the session is
    // present in both pages while pinned.
    // デーモンの "all" ページにもピン留め行が含まれるため、ピン留め中はセッションが両方のページに存在する。
    const pinnedSession = makeSession('pinned-session', {
      displayName: 'Pinned session',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [pinnedSession];
    pinned.data = pinned.sessions;
    active.sessions = [pinnedSession];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockReturnValue(
      new Promise(() => {}),
    );

    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Pinned session']);

    act(() => click(findSessionPinButton('Pinned session')));
    await flushSidebar();

    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'pinned-session',
      { isPinned: false },
    );
    // Optimistically unpinned: gone from the pinned section, back in the
    // unpinned list, while the RPC is in flight.
    // 楽観的にピン解除済み: RPC 応答待ちの間、Pinned セクションから消え、ピン留めされていない一覧に戻る。
    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Pinned session')).toBe(1);
  });

  // 【補足】保存 API が失敗（reject）したら楽観的ピンを取り消し（ロールバック）、onError でユーザーに通知する。
  // 失敗したのにピン留めされて見えると、サーバーとの状態がずれたままになるため。
  it('rolls the optimistic pin back when the daemon RPC fails', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockRejectedValue(
      new Error('daemon unavailable'),
    );
    const onError = vi.fn();

    renderSidebar({ onError });
    await flushSidebar();

    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();

    expect(onError).toHaveBeenCalled();
    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】ピン解除の失敗時も同様に、Pinned セクションへ戻して onError で通知する。
  it('rolls the optimistic unpin back when the daemon RPC fails', async () => {
    const row = makeSession('pinned-session', {
      displayName: 'Pinned session',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [row];
    pinned.data = pinned.sessions;
    active.sessions = [row];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockRejectedValue(
      new Error('daemon unavailable'),
    );
    const onError = vi.fn();

    renderSidebar({ onError });
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Pinned session']);

    act(() => click(findSessionPinButton('Pinned session')));
    await flushSidebar();

    expect(onError).toHaveBeenCalled();
    expect(pinnedListTitles()).toEqual(['Pinned session']);
    expect(sessionTitleCount('Pinned session')).toBe(1);
  });

  // 【補足】保存は成功したが、その後に再取得したカタログ（サーバーの正式なデータ = authoritative）が
  // 「ピン留めされていない」と示した場合は、サーバー側を正として楽観的ピンを捨てる
  // （例: 別クライアントが直後にピン解除した場合）。
  it('drops an optimistic pin when the refreshed catalog contradicts it', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);

    active.sessions = [
      makeSession('plain', { displayName: 'Plain session', isPinned: false }),
    ];
    active.data = active.sessions;
    pinned.sessions = [];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】pinned ページが未読込（data === undefined）の間は、空の sessions を「ピンが無い」という
  // 正式な証拠とみなさず、楽観的ピンを維持すること。
  it('keeps an optimistic pin while the pinned catalog is unloaded', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    pinned.data = undefined;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);

    // The real catalog hook returns a fresh sessions=[] on each render while
    // data remains undefined. Render churn must not count as authoritative
    // evidence that contradicts the successful pin.
    // 本物のカタログフックは、data が undefined のままの間も描画ごとに新しい sessions=[] を返す。
    // こうした描画の揺れ（churn）を、成功したピンと矛盾する正式な証拠として扱ってはならない。
    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】ピン解除後、正式な再取得が all ページ → pinned ページと時間差で届いても、
  // 途中で Pinned セクションに行が復活（ちらつき）しないこと。
  it('keeps an unpin cleared across staggered page refetches', async () => {
    const row = makeSession('pinned-session', {
      displayName: 'Pinned session',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [row];
    pinned.data = pinned.sessions;
    active.sessions = [row];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Pinned session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    // The store cleared every loaded page at toggle time; the authoritative
    // refetches then land one page at a time and must never re-expose the
    // row in the pinned section.
    // ストアは切替時点で読込済みの全ページから行を消している。その後の正式な再取得は 1 ページずつ届くが、
    // どの時点でも Pinned セクションに行を再び出してはならない。
    active.sessions = [
      makeSession('pinned-session', {
        displayName: 'Pinned session',
        isPinned: false,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Pinned session')).toBe(1);

    pinned.sessions = [];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Pinned session')).toBe(1);
  });

  // 【補足】RPC 応答待ちの間に all ページが別の更新で差し替わっても（churn）、ピン状態は失われず、
  // その後 RPC が完了しても Pinned セクションに 1 行だけ残ること。
  // resolvePin に resolve 関数を保存し、任意のタイミングで RPC を完了させている。
  it('keeps an optimistic pin when a page churns while the RPC is in flight', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    let resolvePin: (() => void) | undefined;
    workspaceActions.updateSessionOrganization.mockReturnValue(
      new Promise<void>((resolve) => {
        resolvePin = resolve;
      }),
    );

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);

    // Churn swaps the all-sessions page while the RPC is pending. The store
    // owns the optimistic toggle in the page data, so churned pages carry
    // the pin state forward — here modeled by the store-patched row.
    // RPC 応答待ちの間に、churn で全セッションページが差し替わる。楽観的な切替はストアがページデータ内で
    // 保持しているので、差し替わったページもピン状態を引き継ぐ — ここではストアが書き換えた行（isPinned: true）で表現。
    active.sessions = [
      makeSession('plain', {
        displayName: 'Plain session',
        isPinned: true,
        updatedAt: '2026-01-02T00:00:00.000Z',
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    act(() => resolvePin?.());
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Plain session']);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】楽観的ピンの後に正式な pinned ページ（同じ行を含む）が届いても、行が二重にならないこと。
  it('keeps one row when the authoritative pinned page lands after an optimistic pin', async () => {
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();

    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);

    // The post-toggle catalog refresh lands: the pinned page now carries the
    // authoritative row. No duplicate row may appear.
    // 切替後のカタログ再取得が届き、pinned ページが正式な行を含むようになる。重複行が出てはならない。
    pinned.sessions = [
      makeSession('plain', {
        displayName: 'Plain session',
        isPinned: true,
        pinnedAt: '2026-01-06T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;
    active.sessions = [];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Plain session']);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】確定済みピンの行だけが別の理由（応答生成開始 hasActivePrompt=true など）で更新されてもピンが残ること。
  it('keeps a settled pin when churn refreshes only the row-carrying page', async () => {
    // patchSession (prompt admission, rename) and live-state ticks recreate
    // only the pages carrying the touched row and never touch isPinned. The
    // store owns the optimistic toggle in the page data, so the churned page
    // still carries the pin state and the settled pin must survive it.
    // patchSession（プロンプト受付・名前変更）やライブ状態の定期更新は、変更された行を含むページだけを作り直し、
    // isPinned には触れない。楽観的な切替はストアがページデータ内で保持しているので、作り直されたページも
    // ピン状態を持っており、確定済み（settled: RPC 成功済み）のピンはそれを乗り越えて残らなければならない。
    active.sessions = [makeSession('plain', { displayName: 'Plain session' })];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Plain session']);

    active.sessions = [
      makeSession('plain', {
        displayName: 'Plain session',
        isPinned: true,
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Plain session']);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】レビュー指摘 R5-1 の回帰テスト: 別のピン留め行の更新で pinned ページが差し替わっても、
  // 直前に成功した楽観的ピンが正式な再取得前に消えないこと。
  it('keeps a settled pin when an unrelated pinned row churns (R5-1)', async () => {
    // The R5-1 regression: churn of ANOTHER pinned row (rename, prompt
    // admission, live-state tick) must not drop a successful optimistic pin
    // before its authoritative refetch lands. With store-owned pages the
    // churned pinned page still carries the pinned row.
    // R5-1 の回帰: 「別の」ピン留め行の churn（名前変更、プロンプト受付、ライブ状態の更新）によって、
    // 正式な再取得が届く前に成功済みの楽観的ピンが落ちてはならない。ストアがページを所有するので、
    // 差し替わった pinned ページにもピン留め行は含まれている。
    pinned.sessions = [
      makeSession('other', {
        displayName: 'Existing pin renamed',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;
    active.sessions = [
      makeSession('other', {
        displayName: 'Existing pin renamed',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
      }),
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([
      'Existing pin renamed',
      'Plain session',
    ]);

    // patchSession-style churn of the other pinned row: a fresh pinned-page
    // reference that never touches the toggled row's pin state.
    // patchSession 風の、別ピン留め行の churn: pinned ページの参照は新しくなるが、
    // 切り替えた行のピン状態には触れない。
    pinned.sessions = [
      makeSession('other', {
        displayName: 'Existing pin renamed',
        isPinned: true,
        pinnedAt: '2026-01-01T00:00:00.000Z',
        hasActivePrompt: true,
      }),
      makeSession('plain', {
        displayName: 'Plain session',
        isPinned: true,
      }),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual([
      'Existing pin renamed',
      'Plain session',
    ]);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】ピン解除後、pinned ページだけ先に再取得された時点で、まだ古い all ページの行（isPinned のまま）が
  // Pinned セクションに出てこないこと。
  it('keeps a settled unpin while only the pinned page has refreshed', async () => {
    // The row is carried by both pages. When the pinned-page refetch lands
    // first, the stale all-sessions row (still isPinned) must not surface in
    // the pinned section until its own page refreshes.
    // 行は両方のページに含まれる。pinned ページの再取得が先に届いたとき、古い全セッションページの行
    // （まだ isPinned）は、そのページ自身が更新されるまで Pinned セクションに現れてはならない。
    const row = makeSession('pinned-session', {
      displayName: 'Pinned session',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [row];
    pinned.data = pinned.sessions;
    active.sessions = [row];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Pinned session']);

    act(() => click(findSessionPinButton('Pinned session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    pinned.sessions = [];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Pinned session')).toBe(1);
  });

  // 【補足】ピン解除後に表示範囲（スコープ、例: ワークスペースフィルター）を切り替えて戻しても、
  // 古いページからピン留め行が復活しないこと。
  it('keeps a settled unpin across a scope shift and does not re-expose stale pages', async () => {
    // Switching scopes disables the pinned query (page becomes undefined) and
    // reshapes the all-sessions page into one that cannot carry the row. The
    // store-owned toggle already cleared the row from the store's pages, so
    // switching back to those pages must not re-expose the pinned row.
    // スコープを切り替えると pinned クエリが無効になり（ページは undefined）、全セッションページも
    // 行を含み得ない形に変わる。ストアが所有する切替で既にストアのページから行は消えているので、
    // それらのページに戻ってもピン留め行を再表示してはならない。
    const row = makeSession('plain', {
      displayName: 'Plain session',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [row];
    pinned.data = pinned.sessions;
    active.sessions = [row];
    active.data = active.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    act(() => click(findSessionPinButton('Plain session')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    // The store applied the unpin to its pages: capture that state.
    // ストアはピン解除を自分のページに適用済み: その状態を退避しておく。
    const pinnedAfterToggle = pinned.sessions;
    const activeAfterToggle = active.sessions;

    // Scope shift: pinned query disabled, reshaped all-page drops the row.
    // スコープ切替: pinned クエリは無効、形の変わった all ページには行が無い。
    pinned.data = undefined;
    active.sessions = [];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    // Switching back re-exposes the store-owned pages, still toggled.
    // 元に戻すと、ストア所有のページ（ピン解除が適用済みのまま）が再び使われる。
    pinned.sessions = pinnedAfterToggle;
    pinned.data = pinned.sessions;
    active.sessions = activeAfterToggle;
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual([]);
    expect(sessionTitleCount('Plain session')).toBe(1);
  });

  // 【補足】pinned ページにしか無い行（例: セカンダリワークスペースの行）をピン解除し、再取得で行が消えた後、
  // 別クライアントが再びピン留めした結果が届いたら、古い「解除済み」記録で隠さず表示すること。
  it('reconciles an unpin whose row leaves every list, and never hides a later re-pin', async () => {
    // Rows that exist only in the pinned page (e.g. secondary-workspace rows
    // are absent from the primary all-sessions page): the store-owned unpin
    // drops them from the pinned page at toggle time. A later cross-client
    // re-pin landing in the authoritative page must never be masked by the
    // settled overlay entry.
    // pinned ページにしか無い行（例: セカンダリワークスペースの行はプライマリの全セッションページに無い）は、
    // ストア所有のピン解除によって切替時点で pinned ページから消える。後から別クライアントが再ピン留めし、
    // それが正式なページに届いた場合、確定済みのオーバーレイ（楽観的状態の上書き記録）で隠してはならない。
    const row = makeSession('only-pinned', {
      displayName: 'Only pinned',
      isPinned: true,
      pinnedAt: '2026-01-01T00:00:00.000Z',
    });
    pinned.sessions = [row];
    pinned.data = pinned.sessions;
    workspaceActions.updateSessionOrganization.mockResolvedValue({});

    renderSidebar();
    await flushSidebar();
    expect(pinnedListTitles()).toEqual(['Only pinned']);

    act(() => click(findSessionPinButton('Only pinned')));
    await flushSidebar();
    expect(pinnedListTitles()).toEqual([]);

    // The refresh lands and the pinned page drops the row.
    // 再取得が届き、pinned ページから行が消える。
    pinned.sessions = [];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    // Another client re-pins the session; a stale optimistic unpin entry
    // must not hide it.
    // 別クライアントがセッションを再ピン留めする。古い楽観的ピン解除の記録でそれを隠してはならない。
    pinned.sessions = [
      makeSession('only-pinned', {
        displayName: 'Only pinned',
        isPinned: true,
        pinnedAt: '2026-01-08T00:00:00.000Z',
      }),
    ];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    expect(pinnedListTitles()).toEqual(['Only pinned']);
  });
});

// 【補足】ここからはポータル先が Shadow DOM（attachShadow で作るカプセル化された DOM。他アプリへの埋め込み時に
// スタイルを隔離するため使われる）にある場合のフォーカス制御の検証。
// この it: More → Group で開いたグループ選択メニューを Escape で閉じると、フォーカスが行の More ボタンに戻ること。
// Shadow DOM 内の要素は document.activeElement から直接見えないため、フォーカス復帰処理が壊れやすい。
it('restores More focus after Escape with a shadow portal', async () => {
  active.sessions = [
    makeSession('group-shadow', { displayName: 'Shadow group' }),
  ];
  active.data = active.sessions;
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: ['red'],
  });
  portalHostForCleanup = document.createElement('div');
  const portalRoot = portalHostForCleanup.attachShadow({ mode: 'open' });
  portalRoot.appendChild(document.createElement('div'));
  document.body.appendChild(portalHostForCleanup);
  renderSidebar({
    portalRoot: portalRoot.firstElementChild as HTMLElement,
  });
  await flushSidebar();
  const more = container.querySelector<HTMLButtonElement>(
    '[aria-label="More actions"]',
  );
  expect(more).not.toBeNull();
  await act(async () => click(more!, true));
  const portalMenu = portalRoot.querySelector('[role="menu"]');
  expect(portalMenu).not.toBeNull();
  const group = Array.from(
    portalMenu!.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent === 'Group');
  expect(group).not.toBeUndefined();
  await act(async () => click(group!, true));
  await flushSidebar();
  expect(
    container.querySelector('[data-web-shell-session-group-menu]'),
  ).not.toBeNull();
  const selected = container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-group-menu] [role="menuitemradio"]',
  );
  expect(selected).not.toBeNull();
  await act(async () => {
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(selected);
    });
  });
  await act(async () => {
    selected!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await flushSidebar();
  expect(
    container.querySelector('[data-web-shell-session-group-menu]'),
  ).toBeNull();
  expect(document.activeElement).toBe(more);
});

// 【補足】Shadow DOM のポータルを用意してサイドバーを描画し、指定セッションの More → Group で
// グループ選択メニューを開き、選択肢にフォーカスが入るまで待つ共通ヘルパー。下の 2 テストで使う。
async function openShadowGroup(displayName: string) {
  connection.capabilities = {
    ...organizationCapabilities,
    features: [
      ...organizationCapabilities.features,
      'workspace_session_metadata',
    ],
  };
  active.sessions = [makeSession('group-shadow', { displayName })];
  active.data = active.sessions;
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: ['red'],
  });
  portalHostForCleanup = document.createElement('div');
  const portalRoot = portalHostForCleanup.attachShadow({ mode: 'open' });
  portalRoot.appendChild(document.createElement('div'));
  document.body.appendChild(portalHostForCleanup);
  renderSidebar({ portalRoot: portalRoot.firstElementChild as HTMLElement });
  await flushSidebar();
  const title = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).find((item) => item.textContent === displayName)!;
  const more = title
    .closest('[role="button"]')!
    .querySelector<HTMLButtonElement>('[aria-label="More actions"]')!;
  await act(async () => click(more, true));
  const portalMenu = portalRoot.querySelector('[role="menu"]')!;
  const group = Array.from(
    portalMenu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent === 'Group')!;
  await act(async () => click(group, true));
  await flushSidebar();
  const selected = container.querySelector<HTMLButtonElement>(
    '[data-web-shell-session-group-menu] [role="menuitemradio"]',
  )!;
  await act(async () => {
    await vi.waitFor(() => expect(document.activeElement).toBe(selected));
  });
  return { more, portalRoot };
}

// 【補足】ユーザーがサイドバー外の入力欄にフォーカスを移した後で Escape によりグループメニューが閉じても、
// フォーカスを More ボタンに奪い返さないこと（別の場所で入力中のユーザーを邪魔しない）。
it('does not steal external focus when Escape closes a Group menu', async () => {
  const { more } = await openShadowGroup('External focus');
  const input = document.createElement('input');
  document.body.appendChild(input);
  await act(async () => input.focus());
  expect(document.activeElement).toBe(input);
  expect(
    container.querySelector('[data-web-shell-session-group-menu]'),
  ).not.toBeNull();

  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });

  expect(
    container.querySelector('[data-web-shell-session-group-menu]'),
  ).toBeNull();
  expect(document.activeElement).toBe(input);
  expect(document.activeElement).not.toBe(more);
  input.remove();
});

// 【補足】グループメニューが開いたまま More をキーボード（ArrowDown）で開き直して Rename を選ぶと、
// 名前変更の入力欄にフォーカスが入ること（グループメニューのフォーカス復帰処理が後から奪わない）。
it('keeps Rename focused when More reopens while a Group menu is mounted', async () => {
  const { more, portalRoot } = await openShadowGroup('Rename focus');

  await act(async () => more.focus());
  await act(async () => {
    more.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await vi.waitFor(() => {
    expect(more.getAttribute('aria-expanded')).toBe('true');
  });
  const menuItems = () =>
    Array.from(portalRoot.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(menuItems().map((item) => item.textContent)).toContain('Rename');
  const rename = menuItems().find((item) => item.textContent === 'Rename');
  await act(async () => click(rename));
  await flushSidebar();
  const input = container.querySelector('input[aria-label^="Rename:"]');
  expect(input).not.toBeNull();
  expect(document.activeElement).toBe(input);
});

// 【補足】issue #10391: グループ（ユーザーが作るセッションのまとまり）や色タグに属するセッションをピン留めすると、
// Pinned セクションに移るだけでグループ欄から消え、グループが「· 0」（0 件）と表示される不具合の回帰テスト群。
// 修正後は、ピン留めメンバーは Pinned セクションとグループ欄の両方に描画される（2 か所表示）。
describe('WebShellSidebar pinned group members (issue #10391)', () => {
  const defaultGroupsCatalog = {
    groups: [],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  };

  // 【補足】報告された症状そのものの再現: Design グループの唯一のメンバーをピン留めしても、
  // グループ欄は「· 1」でメンバーを表示し、Pinned セクションにも残り、Ungrouped（未分類）には落ちないこと。
  // 最後に listSessionGroups を既定値へ戻し、後続テストへ影響させない。
  it('keeps pinned sessions inside their group section instead of rendering the group empty', async () => {
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    const member = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [
      member,
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    pinned.sessions = [member];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    // Reported symptom: every member pinned -> group rendered `· 0`.
    // 報告された症状: メンバー全員をピン留めすると、グループが `· 0` と表示された。
    expect(group?.textContent).toContain('· 1');
    expect(group?.textContent).toContain('Pinned member');

    // The pinned row also stays in the dedicated Pinned section.
    // ピン留め行は専用の Pinned セクションにも残る。
    expect(pinnedListTitles()).toContain('Pinned member');

    // ...and it does not fall into Ungrouped.
    // …そして Ungrouped（未分類）には落ちない。
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned member');
    expect(ungrouped?.textContent).toContain('Plain session');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】「Design」グループ（青）が 1 つあるグループ一覧をデーモンが返すように設定するヘルパー。
  function mockDesignGroupCatalog(): void {
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
  }

  // 【補足】セッション検索ダイアログでピン留めメンバーが見つかり（Plain session は絞り込まれて出ない）、
  // その検索操作がサイドバー本体のグループ表示（Design · 1）に影響しないこと。
  // '\u00b7' は中黒「·」の Unicode エスケープ。
  it('finds pinned members in the dialog without changing sidebar groups', async () => {
    mockDesignGroupCatalog();
    const member = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [
      member,
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    pinned.sessions = [member];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    const searchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    );
    expect(searchInput).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      setValue.call(searchInput, 'Pinned member');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();

    expect(document.querySelector('[role="listbox"]')?.textContent).toContain(
      'Pinned member',
    );
    expect(
      document.querySelector('[role="listbox"]')?.textContent,
    ).not.toContain('Plain session');
    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('Pinned member');
    expect(group?.textContent).toContain('\u00b7 1');
    expect(container.textContent ?? '').not.toContain('No sessions');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】2 か所に描画されるピン留めメンバーをグループ側の行でダブルクリック（名前変更開始）しても、
  // 名前変更の入力欄は 1 つだけマウントされること。2 つあると片方の autofocus でもう片方が blur し、
  // その blur ハンドラが名前変更をキャンセルしてしまう（WebShellSidebar.tsx 内のコメント参照）。
  it('mounts a single rename form for a pinned member rendered in two rows', async () => {
    mockDesignGroupCatalog();
    const member = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [member];
    active.data = active.sessions;
    pinned.sessions = [member];
    pinned.data = pinned.sessions;
    connection.sessionId = 'pinned-member';

    renderSidebar();
    await flushSidebar();

    // The member renders twice: in the Pinned section and in its group
    // section. Starting a rename from the group row must mount one form.
    // メンバーは Pinned セクションとグループ欄の 2 か所に描画される。グループ側の行から名前変更を
    // 始めても、マウントされるフォームは 1 つでなければならない。
    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    const groupRow = Array.from(
      group!.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('Pinned member'));
    expect(groupRow).not.toBeUndefined();
    act(() => {
      groupRow!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelectorAll('input[aria-label="Rename: Pinned member"]')
        .length,
    ).toBe(1);

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】ピン留め・非ピン留めが混在するグループでは、グループ欄内で各メンバーがちょうど 1 回ずつ
  // 描画され（all ページと pinned ページの両方に同じ行があっても重複しない）、件数は · 2。
  it('renders each member once when a group mixes pinned and unpinned sessions', async () => {
    mockDesignGroupCatalog();
    const pinnedMember = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    const activeMember = makeSession('active-member', {
      displayName: 'Active member',
      groupId: 'design-group',
    });
    active.sessions = [pinnedMember, activeMember];
    active.data = active.sessions;
    pinned.sessions = [pinnedMember];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('\u00b7 2');
    const titles = Array.from(
      group!.querySelectorAll('[data-web-shell-session-title]'),
    ).map((node) => node.textContent ?? '');
    expect(titles.filter((title) => title === 'Pinned member')).toHaveLength(1);
    expect(titles.filter((title) => title === 'Active member')).toHaveLength(1);
    // The pinned member still renders in the Pinned section too.
    // ピン留めメンバーは Pinned セクションにも引き続き描画される。
    expect(pinnedListTitles()).toContain('Pinned member');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】グループではなく色タグ（color: 'red'）で分類されたセッションでも、ピン留め後に色セクション
  // 「Red」に残ること（#10391 と同種の別経路）。
  it('keeps a pinned color-tagged session in its color section', async () => {
    mockDesignGroupCatalog();
    const colorMember = makeSession('pinned-color', {
      displayName: 'Pinned color',
      color: 'red',
      groupId: null,
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [
      colorMember,
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    pinned.sessions = [colorMember];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    // Color sections render only when non-empty: a pinned row that lost the
    // color classification would make an all-pinned color section disappear
    // entirely — the #10391 membership-loss symptom one path over.
    // 色セクションは空でないときだけ描画される: ピン留め行が色の分類を失うと、全員ピン留めの色セクションが
    // まるごと消えてしまう — #10391 の「所属が失われる」症状の、すぐ隣の経路での発現。
    const colorSection = container.querySelector<HTMLElement>(
      'section[aria-label="Red"]',
    );
    expect(colorSection).not.toBeNull();
    expect(colorSection?.textContent).toContain('\u00b7 1');
    expect(colorSection?.textContent).toContain('Pinned color');
    // The row stays in the Pinned section and never spills into Ungrouped.
    // 行は Pinned セクションに残り、Ungrouped には決してこぼれない。
    expect(pinnedListTitles()).toContain('Pinned color');
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned color');
    expect(ungrouped?.textContent).toContain('Plain session');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】グループ欄はプレビューとして先頭 5 件だけ表示し、残りは展開ボタンの後ろに隠す。
  // ピン留めメンバーはカタログ上の位置（ピン留めが先頭に来る）を保ち、プレビュー内に見えていること。
  it('keeps a pinned member visible in its group preview ahead of unpinned members', async () => {
    mockDesignGroupCatalog();
    const pinnedMember = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    // One pinned member plus five unpinned: the bucket exceeds the preview
    // limit (5), so the pinned row must keep its catalog position (pinned
    // sorts first) instead of being appended after every unpinned member,
    // which would hide it behind the expand button.
    // ピン留め 1 件 + 非ピン留め 5 件: グループの件数がプレビュー上限（5）を超えるので、ピン留め行は
    // カタログ上の位置（ピン留めが先頭）を保たなければならない。非ピン留めメンバー全員の後ろに足されると、
    // 展開ボタンの後ろに隠れてしまう。
    const unpinnedMembers = [1, 2, 3, 4, 5].map((index) =>
      makeSession(`unpinned-${index}`, {
        displayName: `Unpinned ${index}`,
        groupId: 'design-group',
      }),
    );
    active.sessions = [pinnedMember, ...unpinnedMembers];
    active.data = active.sessions;
    pinned.sessions = [pinnedMember];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('\u00b7 6');
    const rows = Array.from(
      group!.querySelectorAll('[data-web-shell-session-title]'),
    ).map((node) => node.textContent ?? '');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toBe('Pinned member');
    expect(group?.textContent).toContain('Show 1 more');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】検索ダイアログで「Active member」を検索すると結果からピン留めメンバーは除かれるが、
  // サイドバー本体の Design グループには両方（· 2）残ること（ダイアログの絞り込みがサイドバーに漏れない）。
  it('filters dialog results without removing pinned members from sidebar groups', async () => {
    mockDesignGroupCatalog();
    const pinnedMember = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [
      pinnedMember,
      makeSession('active-member', {
        displayName: 'Active member',
        groupId: 'design-group',
      }),
    ];
    active.data = active.sessions;
    pinned.sessions = [pinnedMember];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    const searchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    );
    expect(searchInput).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      setValue.call(searchInput, 'Active member');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();

    expect(document.querySelector('[role="listbox"]')?.textContent).toContain(
      'Active member',
    );
    expect(
      document.querySelector('[role="listbox"]')?.textContent,
    ).not.toContain('Pinned member');
    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('\u00b7 2');
    expect(group?.textContent).toContain('Active member');
    expect(group?.textContent).toContain('Pinned member');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】Pinned セクションを折りたたむと、その行はアンマウントされる。この場合はグループ側の行が
  // 名前変更フォームのホストになり、ダブルクリックでフォームが 1 つだけ出ること（どちらにも出ない事故の防止）。
  it('mounts a single rename form from the group row when the Pinned section is collapsed', async () => {
    mockDesignGroupCatalog();
    const member = makeSession('pinned-member', {
      displayName: 'Pinned member',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    active.sessions = [member];
    active.data = active.sessions;
    pinned.sessions = [member];
    pinned.data = pinned.sessions;
    connection.sessionId = 'pinned-member';

    renderSidebar();
    await flushSidebar();

    // Collapse the Pinned section: its rows unmount, so the duplicate group
    // row becomes the rename host.
    // Pinned セクションを折りたたむ: その行がアンマウントされるので、重複していたグループ側の行が
    // 名前変更のホストになる。
    const pinnedToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('Pinned'));
    expect(pinnedToggle).not.toBeUndefined();
    act(() => {
      pinnedToggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      )
        .find((button) => button.textContent?.includes('Pinned'))
        ?.getAttribute('aria-expanded'),
    ).toBe('false');

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    const groupRow = Array.from(
      group!.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('Pinned member'));
    expect(groupRow).not.toBeUndefined();
    act(() => {
      groupRow!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelectorAll('input[aria-label="Rename: Pinned member"]')
        .length,
    ).toBe(1);

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】グループも色も無いピン留めセッションは Pinned セクションだけに出し、Ungrouped には入れない
  // （Ungrouped は Plain session のみ、件数 · 1）。グループ所属を保つ修正の巻き添えで未分類に重複しないこと。
  it('keeps a group-less pinned session out of the Ungrouped section', async () => {
    mockDesignGroupCatalog();
    const pinnedFree = makeSession('pinned-free', {
      displayName: 'Pinned free',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
      // groupId and color stay null: the row has no color/group bucket.
      // groupId と color は null のまま: この行には色/グループの分類先が無い。
    });
    active.sessions = [
      pinnedFree,
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;
    pinned.sessions = [pinnedFree];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    // The pinned row stays in the dedicated Pinned section...
    // ピン留め行は専用の Pinned セクションに残り…
    expect(pinnedListTitles()).toContain('Pinned free');

    // ...and never spills into Ungrouped, which keeps only the plain row.
    // …Ungrouped には決してこぼれない。Ungrouped には通常行だけが残る。
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped).not.toBeNull();
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent).toContain('\u00b7 1');
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned free');

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】セカンダリワークスペース（/tmp/other）のピン留めメンバー版。サイドバー全体の Pinned セクションと
  // セカンダリワークスペース自身のグループ欄に 2 回描画され、グループ側でダブルクリックしてもフォームは 1 つ。
  // セカンダリのデータは useSessionCatalogQueries（pinned ページ）と workspaceByCwd('/tmp/other')
  // （ワークスペース自身の一覧・グループ）の 2 経路から来るので、それぞれをモックしている。
  it('mounts a single rename form for a secondary-workspace pinned member rendered in two rows', async () => {
    // The sidebar-level Pinned section lifts pinned rows out of every
    // workspace; a secondary workspace's own group section keeps the member
    // too (#10391), so the member renders twice and only one row may host
    // the rename form.
    // サイドバー単位の Pinned セクションは、すべてのワークスペースからピン留め行を引き上げて表示する。
    // セカンダリワークスペース自身のグループ欄もメンバーを保持する（#10391）ので、メンバーは 2 回描画され、
    // 名前変更フォームをホストできるのはそのうち 1 行だけ。
    connection.capabilities = {
      ...organizationCapabilities,
      // Qualified-rest rename for non-current secondary sessions.
      // 現在のセッションではないセカンダリのセッションを、ワークスペース修飾付き REST で名前変更するため。
      features: [
        ...organizationCapabilities.features,
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    };
    workspace.capabilities = {
      ...organizationCapabilities,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    const designGroupCatalog = {
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    };
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    const member = makeSession('secondary-member', {
      displayName: 'Secondary member',
      workspaceCwd: '/tmp/other',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    // The sidebar's secondary pinned page carries the grouped member.
    // サイドバーが取得するセカンダリの pinned ページに、グループ所属メンバーが含まれる。
    useSessionCatalogQueries.mockImplementation(
      (
        _client: unknown,
        queries: Array<{
          workspaceCwd: string;
          options?: Record<string, unknown>;
        }>,
      ) =>
        queries.map((query) => {
          if (
            query.workspaceCwd === '/tmp/other' &&
            query.options?.group === 'pinned'
          ) {
            return {
              page: { sessions: [member] },
              loading: false,
              stale: false,
            };
          }
          return {};
        }),
    );
    // The secondary workspace section loads its own session and group pages.
    // セカンダリワークスペースのセクションは、自身のセッション一覧とグループ一覧を読み込む。
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => {
      if (cwd === '/tmp/other') {
        return {
          listWorkspaceSessions: vi.fn().mockResolvedValue([
            member,
            makeSession('secondary-plain', {
              displayName: 'Secondary plain',
              workspaceCwd: '/tmp/other',
            }),
          ]),
          listSessionGroups: vi.fn().mockResolvedValue(designGroupCatalog),
        };
      }
      return {
        listWorkspaceSessions: vi.fn().mockResolvedValue([]),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [],
          colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
        }),
      };
    });
    pinned.sessions = [];
    pinned.data = pinned.sessions;
    active.sessions = [];
    active.data = active.sessions;
    connection.sessionId = 'secondary-member';

    renderSidebar();
    await flushSidebar();
    await flushSidebar();

    // The member renders twice: in the Pinned section and in the secondary
    // workspace's group section.
    // メンバーは Pinned セクションとセカンダリワークスペースのグループ欄の 2 か所に描画される。
    expect(sessionTitleCount('Secondary member')).toBe(2);
    const group = Array.from(
      container.querySelectorAll<HTMLElement>('section[aria-label="Design"]'),
    ).find((section) => section.textContent?.includes('Secondary member'));
    expect(group).not.toBeUndefined();
    const groupRow = Array.from(
      group!.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('Secondary member'));
    expect(groupRow).not.toBeUndefined();
    act(() => {
      groupRow!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelectorAll('input[aria-label="Rename: Secondary member"]')
        .length,
    ).toBe(1);
  });

  // 【補足】初回読込時の競合（race）: pinned ページがまだ届かない（またはエラーで 30 秒後まで再試行しない）間は、
  // Pinned セクションにホスト行が無い。その場合はワークスペースのグループ行が自分でフォームをホストすること。
  it('mounts the rename form on the workspace row while the pinned page is absent', async () => {
    // Cold-load race: the secondary workspace's own session page settles
    // before the sidebar's secondary pinned catalog page (or the pinned
    // query errors and retries only after 30s). `pinnedSessions` then lacks
    // the member, so the Pinned section renders no host row for it — the
    // workspace group row must host the rename form itself instead of being
    // suppressed, otherwise double-click rename is a silent no-op.
    // コールドロード（初回読込）時の競合: セカンダリワークスペース自身のセッションページが、サイドバーの
    // セカンダリ pinned カタログページより先に確定する（あるいは pinned クエリがエラーになり、30 秒後まで
    // 再試行しない）。このとき `pinnedSessions` にはメンバーが無いので、Pinned セクションにはホスト行が描画されない —
    // ワークスペースのグループ行は抑止されず、自分で名前変更フォームをホストしなければならない。
    // さもないとダブルクリックでの名前変更が何も起きない（黙って無視される）。
    connection.capabilities = {
      ...organizationCapabilities,
      features: [
        ...organizationCapabilities.features,
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    };
    workspace.capabilities = {
      ...organizationCapabilities,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    };
    const designGroupCatalog = {
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    };
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    const member = makeSession('secondary-member', {
      displayName: 'Secondary member',
      workspaceCwd: '/tmp/other',
      groupId: 'design-group',
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    // The secondary pinned catalog page never settles (absent query result),
    // so `pinnedSessions` stays empty and the Pinned section never renders.
    // セカンダリの pinned カタログページは確定しない（クエリ結果が空オブジェクト）ので、
    // `pinnedSessions` は空のままで、Pinned セクションは描画されない。
    useSessionCatalogQueries.mockImplementation(
      (_client: unknown, queries: Array<{ workspaceCwd: string }>) =>
        queries.map(() => ({})),
    );
    // The secondary workspace section loads its own session page carrying
    // the pinned member.
    // セカンダリワークスペースのセクションは、ピン留めメンバーを含む自身のセッションページを読み込む。
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => {
      if (cwd === '/tmp/other') {
        return {
          listWorkspaceSessions: vi.fn().mockResolvedValue([member]),
          listSessionGroups: vi.fn().mockResolvedValue(designGroupCatalog),
        };
      }
      return {
        listWorkspaceSessions: vi.fn().mockResolvedValue([]),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [],
          colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
        }),
      };
    });
    pinned.sessions = [];
    pinned.data = pinned.sessions;
    active.sessions = [];
    active.data = active.sessions;
    connection.sessionId = 'secondary-member';

    renderSidebar();
    await flushSidebar();
    await flushSidebar();

    // No host row exists in the Pinned section...
    // Pinned セクションにはホスト行が無い…
    expect(pinnedListTitles()).not.toContain('Secondary member');
    // ...so the only rendered copy is the workspace group row.
    // …なので、描画されている唯一のコピーはワークスペースのグループ行。
    expect(sessionTitleCount('Secondary member')).toBe(1);
    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    const groupRow = Array.from(
      group!.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((element) => element.textContent?.includes('Secondary member'));
    expect(groupRow).not.toBeUndefined();
    act(() => {
      groupRow!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await flushSidebar();

    expect(
      container.querySelectorAll('input[aria-label="Rename: Secondary member"]')
        .length,
    ).toBe(1);
  });
});

// 【補足】会話内容検索（デーモンの searchWorkspaceSessions。本文の一致箇所 snippet を返す）で、サイドバーの
// 一覧に読み込まれていないセッション（ghost = 幽霊ヒット）がヒットした場合の扱いを検証する。
// ghost は検索ダイアログ内にだけ 1 回表示し、サイドバー本体のグループ/Ungrouped 欄には混ぜず、
// ダイアログ内では編集操作（ボタンや入力欄）を出さない。
describe('WebShellSidebar content-search ghosts', () => {
  const defaultGroupsCatalog = {
    groups: [],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  };

  function mockDesignGroupCatalog(): void {
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
  }

  // 【補足】この describe 内だけの追加初期化: 内容検索は既定でヒットなし。
  beforeEach(() => {
    workspace.client.searchWorkspaceSessions.mockResolvedValue({
      results: [],
    });
  });

  // 【補足】内容検索の 1 件分（セッション + 一致箇所の抜粋）を作る。表示名は「Ghost <id>」。
  function ghostHit(
    sessionId: string,
    over: Partial<DaemonSessionSummary> = {},
  ): {
    session: DaemonSessionSummary;
    snippet: string;
  } {
    return {
      session: makeSession(sessionId, {
        displayName: `Ghost ${sessionId}`,
        ...over,
      }),
      snippet: 'qdrant excerpt',
    };
  }

  // 【補足】検索ダイアログの結果リスト（listbox）内で、指定の表示名を含む選択肢の数を数える。
  function sessionRowCount(displayName: string): number {
    return Array.from(
      document.querySelectorAll('[role="listbox"] [role="option"]'),
    ).filter((node) => node.textContent?.includes(displayName)).length;
  }

  // 【補足】検索ダイアログを開いて文字列を入力し、検索フックのデバウンス（入力が止まるまで待つ処理、300ms）と
  // モックしたデーモンの往復を実時間 400ms 待ってから戻る。
  async function typeSearchQuery(text: string): Promise<void> {
    const searchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    );
    expect(searchButton).not.toBeNull();
    act(() => {
      searchButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    );
    expect(searchInput).not.toBeNull();
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      setValue.call(searchInput, text);
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Past the hook's 300ms debounce plus the mocked daemon round-trip.
    // フックの 300ms デバウンスと、モックしたデーモンへの往復が終わるまで待つ。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await flushSidebar();
  }

  // 【補足】機能を何も広告しない構成で、ピン留めされた ghost が検索ダイアログに抜粋付きで 1 回だけ表示され、
  // サイドバー本体（container）には現れないこと。
  it('renders a pinned ghost hit with its snippet in the search dialog', async () => {
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = connection.capabilities;
    workspace.client.searchWorkspaceSessions.mockResolvedValue({
      results: [
        ghostHit('pinned', {
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        }),
      ],
    });

    renderSidebar();
    await flushSidebar();
    await typeSearchQuery('qdrant');

    expect(sessionRowCount('Ghost pinned')).toBe(1);
    expect(document.querySelector('[role="listbox"]')?.textContent).toContain(
      'qdrant excerpt',
    );
    expect(container.textContent).not.toContain('Ghost pinned');
  });

  // 【補足】セッション整理（グループ）機能が有効な構成でも、ghost を Ungrouped などのサイドバーの欄に
  // 注入せず、ダイアログ内にだけ表示すること。
  it('finds a pinned ghost with organization enabled without injecting it into sidebar groups', async () => {
    mockDesignGroupCatalog();
    // The group section must survive the query filter for the sectioned
    // renderer to exist at all (empty sections are hidden while searching),
    // and an ungrouped session must exist at first sync so the Ungrouped
    // section registers as known (mid-session-new sections auto-collapse).
    // セクション分けの描画処理が存在するには、グループ欄が検索の絞り込みで残らなければならない
    // （検索中は空のセクションを隠すため）。また、初回同期の時点で未分類のセッションが存在し、
    // Ungrouped セクションが「既知」として登録されている必要がある（セッションの途中で新しく現れた
    // セクションは自動で折りたたまれるため）。
    const member = makeSession('design-member', {
      displayName: 'qdrant design member',
      groupId: 'design-group',
    });
    active.sessions = [member, makeSession('plain', { displayName: 'plain' })];
    active.data = active.sessions;
    workspace.client.searchWorkspaceSessions.mockResolvedValue({
      results: [
        ghostHit('pinned', {
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        }),
      ],
    });

    renderSidebar();
    await flushSidebar();
    await typeSearchQuery('qdrant');

    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped).not.toBeNull();
    expect(ungrouped?.textContent).not.toContain('Ghost pinned');
    expect(document.querySelector('[role="listbox"]')?.textContent).toContain(
      'qdrant excerpt',
    );
    expect(sessionRowCount('Ghost pinned')).toBe(1);

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });

  // 【補足】検索ヒットのセッションがサイドバーの Pinned セクションにもある場合でも、ダイアログ内では 1 回だけ。
  // その後サイドバーのカタログが更新されて Pinned から消えても、検索結果は重複も消失もしないこと。
  it('renders a pinned content hit exactly once, whoever the Pinned section carries', async () => {
    const ghost = ghostHit('pinned', {
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    workspace.client.searchWorkspaceSessions.mockResolvedValue({
      results: [ghost],
    });
    // The pinned page carries the session while the loaded catalog page
    // does not — the Pinned section owns the row (R4-1 passive arm).
    // pinned ページはセッションを含むが、読込済みのカタログページは含まない —
    // この行の持ち主は Pinned セクション（レビュー指摘 R4-1 の受動側のケース）。
    pinned.sessions = [ghost.session];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();
    await typeSearchQuery('qdrant');

    expect(sessionRowCount('Ghost pinned')).toBe(1);
    expect(
      pinnedListTitles().some((title) => title.startsWith('Ghost pinned')),
    ).toBe(true);

    // A sidebar catalog refresh must not duplicate or drop the search hit.
    // サイドバーのカタログ更新で、検索ヒットが重複したり消えたりしてはならない。
    pinned.sessions = [];
    pinned.data = pinned.sessions;
    renderSidebar();
    await flushSidebar();

    expect(sessionRowCount('Ghost pinned')).toBe(1);
  });

  // 【補足】ghost の結果行にはボタンや入力欄（名前変更などの編集操作）が無く、クリックしても
  // 名前変更ダイアログなどは開かない（開くのはセッションそのもの）。現在セッションにして、本来なら
  // 名前変更が可能な条件にしたうえで編集 UI が出ないことを確かめている。
  it('opens a pinned ghost result without exposing sidebar editing actions', async () => {
    mockDesignGroupCatalog();
    // The group section must survive the query filter for the sectioned
    // renderer to exist at all (empty sections are hidden while searching),
    // and an ungrouped session must exist at first sync so the Ungrouped
    // section registers as known (mid-session-new sections auto-collapse).
    // （上のテストと同じ前提）検索中は空のセクションを隠すので、グループ欄が絞り込みで残るようにし、
    // 初回同期時に未分類セッションを置いて Ungrouped を「既知」のセクションとして登録させる。
    const member = makeSession('design-member', {
      displayName: 'qdrant design member',
      groupId: 'design-group',
    });
    active.sessions = [member, makeSession('plain', { displayName: 'plain' })];
    active.data = active.sessions;
    const ghost = ghostHit('pinned', {
      isPinned: true,
      pinnedAt: '2026-01-02T00:00:00.000Z',
    });
    workspace.client.searchWorkspaceSessions.mockResolvedValue({
      results: [ghost],
    });
    // Rename for non-current sessions requires workspace metadata
    // capabilities the harness doesn't enable; the current session always
    // renames, mirroring the existing single-rename-form test.
    // 現在のセッションではないセッションの名前変更には、ハーネスが有効にしていないワークスペースメタデータ機能が
    // 必要になる。現在のセッションは常に名前変更できるので、既存の「名前変更フォームは 1 つ」テストに倣う。
    connection.sessionId = 'pinned';

    renderSidebar();
    await flushSidebar();
    await typeSearchQuery('qdrant');

    const ghostRow = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="listbox"] [role="option"]',
      ),
    ).find((element) => element.textContent?.includes('Ghost pinned'));
    expect(ghostRow).not.toBeUndefined();
    expect(ghostRow!.querySelector('button, input')).toBeNull();
    act(() => {
      ghostRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushSidebar();

    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull();

    workspaceActions.listSessionGroups.mockResolvedValue(defaultGroupsCatalog);
  });
});

// 【補足】セッション行に紐づく PR（プルリクエスト）のバッジと、行右端のアクションボタン領域の幅
// （CSS 変数 --session-actions-width）の関係を検証する。ホバーでボタンが出たときにバッジがずれたり、
// ボタンの無い行が余計な幅を取ったりしないためのテスト群。
describe('WebShellSidebar PR badge rows', () => {
  // 【補足】表示名の行にある、PR バッジ等を置くメタ情報スロット要素を返す。
  function metaSlotFor(displayName: string): HTMLElement {
    const title = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find((node) => node.textContent === displayName);
    const slot = title
      ?.closest('[role="button"]')
      ?.querySelector<HTMLElement>('[class*="sessionMetaSlot"]');
    if (!slot) throw new Error(`No meta slot found for ${displayName}`);
    return slot;
  }

  // 【補足】PR バッジを表示する行は、More ボタン 1 つ分（26px）の幅を常に確保しておく（sessionMetaSlotReserved）。
  // 安全でない URL（javascript:）の PR は除外されバッジが出ないので確保しない。PR の無い行も確保しない。
  it('reserves the default dropdown width on rows that show a PR badge', async () => {
    active.sessions = [
      makeSession('with-pr', {
        displayName: 'With PR',
        prs: [{ number: 14990, url: 'https://github.com/o/r/pull/14990' }],
      }),
      makeSession('unsafe-pr', {
        displayName: 'Unsafe PR',
        prs: [{ number: 1, url: 'javascript:alert(1)' }],
      }),
      makeSession('plain', { displayName: 'Plain session' }),
    ];
    active.data = active.sessions;

    renderSidebar({ sessionActions: { inlineItems: [] } });
    await flushSidebar();

    // The default More button must not slide the badge under the pointer.
    // 既定の More ボタンが現れたときに、バッジをポインターの下で横に滑らせてはならない。
    const withPr = metaSlotFor('With PR');
    expect(withPr.className).toMatch(/sessionMetaSlotReserved/);
    expect(withPr.style.getPropertyValue('--session-actions-width')).toBe(
      '26px',
    );
    // A filtered binding renders no badge, so there is nothing to hold still.
    // 除外された PR 紐づけはバッジを描画しないので、位置を固定すべきものが無い。
    expect(metaSlotFor('Unsafe PR').className).not.toMatch(
      /sessionMetaSlotReserved/,
    );
    expect(metaSlotFor('Plain session').className).not.toMatch(
      /sessionMetaSlotReserved/,
    );
  });

  // 【補足】ポインター種別のメディアクエリ（TOUCH_COMPOSER_QUERY: 粗いポインター = タッチ）や狭い画面幅の
  // 変化に、描画済みの行が追従することを検証する。matchMedia をスパイで差し替え、change リスナーを
  // 保存しておき、setCoarse / setNarrowViewport で状態を変えてリスナーを手動で呼ぶ。期待する挙動:
  //   1. マウス: 明示設定した行内 Pin ボタンが出る（幅 52px = 2 ボタン分）
  //   2. タッチ: Pin が消え More だけ（幅 36px）
  //   3. マウスに戻すと Pin が復活し、狭い画面幅になっても Pin は残る
  //   4. タッチ + 狭い画面 → 狭さを解除してもタッチなので Pin は無い。More からシートを開くと Pin が選べる
  it('follows pointer media changes with explicit inline actions', async () => {
    const narrowViewportQuery = '(max-width: 280px)';
    const states = new Map([
      [TOUCH_COMPOSER_QUERY, false],
      [narrowViewportQuery, false],
    ]);
    const listeners = new Map<
      string,
      Set<(event: MediaQueryListEvent) => void>
    >();
    const coarseMedia = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation((query) => {
        const registered = new Set<(event: MediaQueryListEvent) => void>();
        listeners.set(query, registered);
        return {
          matches: states.get(query) === true,
          media: query,
          addEventListener: (
            type: string,
            listener: (event: MediaQueryListEvent) => void,
          ) => {
            if (type === 'change') registered.add(listener);
          },
          removeEventListener: (
            type: string,
            listener: (event: MediaQueryListEvent) => void,
          ) => {
            if (type === 'change') registered.delete(listener);
          },
        } as MediaQueryList;
      });
    const setCoarse = async (matches: boolean) => {
      states.set(TOUCH_COMPOSER_QUERY, matches);
      await act(async () => {
        for (const listener of listeners.get(TOUCH_COMPOSER_QUERY) ?? [])
          listener({ matches } as MediaQueryListEvent);
      });
    };
    const setNarrowViewport = async (matches: boolean) => {
      states.set(narrowViewportQuery, matches);
      await act(async () => {
        for (const listener of listeners.get(narrowViewportQuery) ?? [])
          listener({ matches } as MediaQueryListEvent);
      });
    };
    try {
      active.sessions = [
        makeSession('coarse-actions', { displayName: 'Coarse actions' }),
      ];
      active.data = active.sessions;
      renderSidebar({ sessionActions: { inlineItems: ['pin'] } });
      await flushSidebar();

      const slot = metaSlotFor('Coarse actions');
      const row = slot.closest('[role="button"]');
      expect(row?.querySelector('button[aria-label="Pin"]')).not.toBeNull();
      expect(slot.style.getPropertyValue('--session-actions-width')).toBe(
        '52px',
      );

      await setCoarse(true);
      expect(row?.querySelector('button[aria-label="Pin"]')).toBeNull();
      expect(slot.style.getPropertyValue('--session-actions-width')).toBe(
        '36px',
      );

      // Fine pointers preserve an explicitly configured inline action again.
      // 細かいポインター（マウス）に戻ると、明示設定された行内アクションが再び表示される。
      await setCoarse(false);
      expect(row?.querySelector('button[aria-label="Pin"]')).not.toBeNull();
      await setNarrowViewport(true);
      expect(row?.querySelector('button[aria-label="Pin"]')).not.toBeNull();

      await setCoarse(true);
      expect(row?.querySelector('button[aria-label="Pin"]')).toBeNull();
      await setNarrowViewport(false);
      expect(row?.querySelector('button[aria-label="Pin"]')).toBeNull();
      const more = row?.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      );
      await act(async () => click(more!, true));
      const sheet = document.querySelector<HTMLElement>(
        '[data-web-shell-session-action-sheet]',
      );
      expect(sheet).not.toBeNull();
      const pin = Array.from(
        sheet!.querySelectorAll<HTMLElement>('button'),
      ).find((item) => item.textContent?.trim() === 'Pin');
      expect(pin).toBeDefined();
    } finally {
      coarseMedia.mockRestore();
    }
  });

  // 【補足】PR バッジ（リンク）のダブルクリックでは名前変更を始めないが、タイトル部分のダブルクリックでは
  // 従来どおり名前変更フォームが開くこと。
  it('keeps plain-title double-click rename while excluding PR controls', async () => {
    active.sessions = [
      makeSession('session-a', {
        displayName: 'With PR',
        prs: [{ number: 14990, url: 'https://github.com/o/r/pull/14990' }],
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-a';
    renderSidebar({ sessionActions: { inlineItems: [] } });
    await flushSidebar();

    const pr = container.querySelector(
      'a[href="https://github.com/o/r/pull/14990"]',
    );
    expect(pr).not.toBeNull();
    await act(async () => {
      pr?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(
      container.querySelector('input[aria-label="Rename: With PR"]'),
    ).toBeNull();

    const title = container.querySelector('[data-web-shell-session-title]');
    await act(async () => {
      title?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(
      container.querySelector('input[aria-label="Rename: With PR"]'),
    ).not.toBeNull();
  });

  // 【補足】アクションを 1 つも出さない設定（items: []）の行は、PR バッジがあっても幅 0px を明示する。
  it('reserves nothing on a row without actions', async () => {
    active.sessions = [
      makeSession('with-pr', {
        displayName: 'With PR',
        prs: [{ number: 14990, url: 'https://github.com/o/r/pull/14990' }],
      }),
    ];
    active.data = active.sessions;

    renderSidebar({ sessionActions: { items: [] } });
    await flushSidebar();

    // Unset, the variable falls back to the stylesheet's 78px and the row
    // grows on hover for buttons it never shows.
    // 未設定だと変数はスタイルシートの 78px にフォールバックし、決して表示しないボタンのために
    // ホバー時に行が広がってしまう。
    expect(
      metaSlotFor('With PR').style.getPropertyValue('--session-actions-width'),
    ).toBe('0px');
  });
});

// 【補足】派生セッション（parentSessionId を持つ子セッション。例: 親会話から分岐・委譲して作られたもの【推測】）を
// 親の下にツリー状に折りたたんで表示する機能のテスト群。展開状態は localStorage
// （`qwen.web-shell.sidebar.session-tree-expanded:<ワークスペースキー>`）に保存される。
describe('WebShellSidebar session tree', () => {
  const flatCapabilities = { qwenCodeVersion: '1.2.3', features: [] };

  // 【補足】機能なしの構成で、親セッションと子（派生）セッションの 2 件を用意する。
  function primeDerived() {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    active.sessions = [
      makeSession('parent', { displayName: 'Parent session' }),
      makeSession('child', {
        displayName: 'Derived session',
        parentSessionId: 'parent',
      }),
    ];
    active.data = active.sessions;
  }

  // 【補足】指定タイトルの行にある、子セッションの展開/折りたたみトグル（シェブロン）を返す。
  function toggleOf(sessionTitle: string): HTMLElement | null {
    const row = [
      ...container.querySelectorAll<HTMLElement>('[role="button"]'),
    ].find((candidate) => candidate.textContent?.includes(sessionTitle));
    return (
      row?.querySelector<HTMLElement>('[class*="sessionTreeToggle"]') ?? null
    );
  }

  // 【補足】既定では子は親の下に畳まれて見えず、親のトグルは aria-expanded=false・「1 sub-session」。
  it('collapses a derived session under its parent in the main list', async () => {
    primeDerived();
    renderSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Parent session');
    expect(container.textContent).not.toContain('Derived session');
    const toggle = toggleOf('Parent session');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('1 sub-session');
  });

  // 【補足】トグルを押すと子が深さ 1（data-session-tree-depth="1"）で表示され、展開状態が localStorage に保存される。
  it('expands the derived session and persists the toggle', async () => {
    primeDerived();
    renderSidebar();
    await flushSidebar();

    act(() => click(toggleOf('Parent session')!));
    await flushSidebar();

    expect(container.textContent).toContain('Derived session');
    const childRow = [
      ...container.querySelectorAll<HTMLElement>('[role="button"]'),
    ].find((candidate) => candidate.textContent?.includes('Derived session'));
    expect(childRow?.getAttribute('data-session-tree-depth')).toBe('1');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.session-tree-expanded:primary:/tmp/project',
      ),
    ).toContain('parent');
  });

  // 【補足】親子が同じグループに属する場合、グループ欄の中でも同じく子が畳まれ、トグルで展開できること。
  it('nests a derived session inside its group section', async () => {
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'design-group',
          name: 'Design',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    });
    active.sessions = [
      makeSession('group-parent', {
        displayName: 'Group parent',
        groupId: 'design-group',
      }),
      makeSession('group-child', {
        displayName: 'Group child',
        groupId: 'design-group',
        parentSessionId: 'group-parent',
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    const group = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(group).not.toBeNull();
    expect(group?.textContent).toContain('Group parent');
    expect(group?.textContent).not.toContain('Group child');
    expect(
      group
        ?.querySelector('[class*="sessionTreeToggle"]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');

    act(() =>
      click(group!.querySelector<HTMLElement>('[class*="sessionTreeToggle"]')!),
    );
    await flushSidebar();

    expect(
      container.querySelector('section[aria-label="Design"]')?.textContent,
    ).toContain('Group child');
  });

  // 【補足】親だけがアーカイブされて一覧に無い場合、子は深さ 0（トップレベル）として表示し、
  // 親が見つからないせいで子が辿れなくならないこと。
  it('keeps an unarchived child reachable after its parent is archived', async () => {
    // Archiving only the parent removes it from the active page; the child is
    // still active and must stay reachable from the sidebar.
    // 親だけをアーカイブすると、親は active ページから消える。子はまだアクティブなので、
    // サイドバーから辿れるままでなければならない。
    active.sessions = [
      makeSession('orphaned-child', {
        displayName: 'Archived parent child',
        parentSessionId: 'archived-parent',
      }),
    ];
    active.data = active.sessions;

    renderSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Archived parent child');
    const row = [
      ...container.querySelectorAll<HTMLElement>('[role="button"]'),
    ].find((candidate) =>
      candidate.textContent?.includes('Archived parent child'),
    );
    expect(row?.getAttribute('data-session-tree-depth')).toBe('0');
  });

  // 【補足】トグル（シェブロン）上で Enter キーを押しても、行のクリック扱いでセッションを開かないこと
  // （キーイベントが行へバブリングして loadSession が呼ばれる事故の防止）。
  it('does not open the session when Enter is pressed on the chevron', async () => {
    primeDerived();
    renderSidebar();
    await flushSidebar();

    const toggle = toggleOf('Parent session')!;
    act(() => {
      toggle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flushSidebar();

    expect(loadSession).not.toHaveBeenCalled();
  });

  // 【補足】親がピン留めされて Pinned セクションへ引き上げられた場合、子は通常一覧にフラットに表示し、
  // 見えない親の下に畳まれて行方不明にならないこと。
  it('keeps the child flat when its parent is pinned into the Pinned section', async () => {
    connection.capabilities = flatCapabilities;
    workspace.capabilities = flatCapabilities;
    const pinnedParent = makeSession('pinned-parent', {
      displayName: 'Pinned parent',
      isPinned: true,
    });
    // The daemon's all-sessions page keeps a pinned row in place (isPinned),
    // while the project list lifts it into the Pinned section.
    // デーモンの全セッションページはピン留め行をその場に残す（isPinned）が、
    // プロジェクトの一覧はそれを Pinned セクションへ引き上げる。
    active.sessions = [
      pinnedParent,
      makeSession('child', {
        displayName: 'Derived session',
        parentSessionId: 'pinned-parent',
      }),
    ];
    active.data = active.sessions;
    pinned.sessions = [pinnedParent];
    pinned.data = pinned.sessions;

    renderSidebar();
    await flushSidebar();

    expect(container.textContent).toContain('Derived session');
  });
});
