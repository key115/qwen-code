// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement,
  flushSidebar,
  installSidebarDomShims,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
import type { ActivityEntry } from './activity-model';

// 【補足】このファイルの役割: サイドバーの「Group by（グループ化）」表示オプションを検証するテスト。
// セッション一覧は 2 つの表示モードを持つ:
//   - 'Workspace'（既定）: ワークスペース（作業ディレクトリ）ごとのセクションに分けて表示
//   - 'Activity date': 全ワークスペースを横断し、最終更新日で「Today」などの日付グループに分けて表示
//     （ActivityDateSessions.tsx。データは use-activity-catalog.ts の useActivityCatalog から取得）
// 主な観点: モード切替と localStorage（キー `web-shell:session-group-by:<origin>`）への保存、
// 日付モードでピン留め・スケジュール実行・音声・チャネル由来のセッションを除外すること、
// 楽観的更新（optimistic update）中のピン状態の反映、そして日付モードを使えない条件
// （未信頼ワークスペース、REST 機能不足、チャネル表示、管理ワークスペース、「ワークスペースなし」フィルター）
// ではワークスペース表示へフォールバックし、メニューから「Group by」自体を隠すこと。
//
// 【補足】vi.hoisted でモックの状態オブジェクトを作る。このファイルは共通ハーネスの createSidebarMocks を使わず、
// 必要最小限の接続（connection）・ワークスペース（workspace）・セッション一覧（active）・
// アクティビティカタログ（activity）を自前で定義している。vi.mock の巻き上げ後もファクトリから参照できる。
const { connection, workspace, workspaceActions, active, activity } =
  vi.hoisted(() => {
    const active = {
      sessions: [] as DaemonSessionSummary[],
      data: [] as DaemonSessionSummary[] | undefined,
      loading: false,
      error: null as Error | null,
      reload: vi.fn().mockResolvedValue(undefined),
      deleteSession: vi.fn().mockResolvedValue(true),
      archiveSession: vi.fn().mockResolvedValue(true),
      unarchiveSession: vi.fn().mockResolvedValue(true),
      exportSession: vi.fn(),
    };
    return {
      connection: {
        status: 'connected',
        sessionId: null as string | null,
        workspaceCwd: '/tmp/project',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
      },
      workspace: {
        baseUrl: '',
        capabilities: undefined as
          | {
              qwenCodeVersion: string;
              features: string[];
              workspaces?: DaemonWorkspaceCapability[];
            }
          | undefined,
        client: {
          getWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          setWorkspaceOrder: vi.fn().mockResolvedValue({ cwds: [] }),
          searchWorkspaceSessions: vi.fn().mockResolvedValue({ results: [] }),
          workspaceByCwd: vi.fn(() => ({
            listWorkspaceSessions: vi.fn().mockResolvedValue([]),
            workspaceGit: vi
              .fn()
              .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
            listSessionGroups: vi
              .fn()
              .mockResolvedValue({ groups: [], colorOptions: [] }),
            updateSessionOrganization: vi.fn().mockResolvedValue({}),
            workspaceChannelTypes: vi.fn().mockResolvedValue([]),
            workspaceChannels: vi
              .fn()
              .mockResolvedValue({ revision: '0', instances: {} }),
          })),
        },
        refreshCapabilities: vi.fn(),
      },
      workspaceActions: {
        addWorkspace: vi.fn(),
        updateWorkspace: vi.fn(),
        removeWorkspace: vi.fn(),
        listSessionGroups: vi
          .fn()
          .mockResolvedValue({ groups: [], colorOptions: [] }),
        updateSessionOrganization: vi.fn().mockResolvedValue({}),
      },
      active,
      activity: {
        entries: [] as ActivityEntry[],
        open: false,
        loading: false,
        unavailable: false,
        hasMore: false,
        retry: vi.fn(),
        archive: vi.fn(),
        undo: vi.fn(),
        loadPreview: vi.fn(),
      },
    };
  });

// 【補足】デーモン接続系 React フックを上の固定オブジェクトを返すスタブに置き換える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
  useConnection: () => connection,
  useActions: () => ({ renameSession: vi.fn() }),
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: () => active,
  useChannels: () => ({ data: undefined, catalog: [], channels: {} }),
}));

// 【補足】セッションカタログのフック群。useWebShellSessions は enabled=false なら空、そうでなければ
// active の内容を返す（resolveWebShellSessions はハーネスの共通関数）。他は何もしないスタブ。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
  }) =>
    resolveWebShellSessions(active, options?.enabled !== false, {
      routeKind: 'legacy',
      workspaceCwd: connection.workspaceCwd,
      options,
    }),
  useSessionCatalogController: () => ({
    refreshQueries: vi.fn(),
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => ({
    sessions: [],
    loading: false,
    error: undefined,
    reload: vi.fn().mockResolvedValue({ sessions: [] }),
  }),
  useSessionCatalogQueries: () => [],
}));

// 【補足】日付モードのデータ源 useActivityCatalog をスタブ化する。サイドバーが渡す open フラグを
// activity.open に記録するので、「日付モードが有効になって取得を開始したか」を activity.open で検証できる。
vi.mock('./use-activity-catalog', () => ({
  activityKey: (workspaceCwd: string, sessionId: string) =>
    JSON.stringify([workspaceCwd, sessionId]),
  useActivityCatalog: (options: { open: boolean }) => {
    activity.open = options.open;
    return activity;
  },
}));

// 【補足】セッション検索ダイアログを、押すと固定の検索結果（search-hit @ /tmp/project）を onSelect に
// 渡すだけのボタンに置き換える。日付モードでも検索からセッションを開けることの確認用。
vi.mock('./SessionSearchDialog', () => ({
  SessionSearchDialog: (props: {
    onSelect: (value: {
      session: { sessionId: string };
      workspaceCwd: string;
    }) => void;
  }) => (
    <button
      data-testid="session-search-result"
      onClick={() =>
        props.onSelect({
          session: { sessionId: 'search-hit' },
          workspaceCwd: '/tmp/project',
        })
      }
    >
      Search result
    </button>
  ),
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

// 【補足】既定のデーモン機能: 複数ワークスペース、ワークスペース修飾付き REST、セッションメタデータ、
// セッション整理（ピン留め/グループ）に対応し、信頼済みワークスペースが 2 つある構成。
// `satisfies` は「この型に適合するか検査しつつ、変数の型は具体的なリテラル型のまま保つ」TypeScript の構文
// （Java にはない。型注釈 `: T` と違い、capabilities.workspaces.slice などが具体的な型で使える）。
const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_organization',
  ],
  workspaces: [
    {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    },
    {
      id: 'second',
      cwd: '/tmp/second',
      primary: false,
      trusted: true,
      removable: true,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;
const onLoadSession = vi.fn();

// 【補足】サイドバーを描画する。行内アクションにピン留めボタンを出す設定（inlineItems: ['pin']）を既定にし、
// overrides で任意の props を上書きできる。ComponentProps<typeof X> は「コンポーネント X の props 型」を取り出す型。
function renderSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => {
    root.render(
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
          onLoadSession={onLoadSession}
          onError={() => {}}
          sessionActions={{ inlineItems: ['pin'] }}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】アクティビティカタログの 1 件（キーはワークスペース + セッション ID の JSON 文字列）を作るヘルパー。
// 既定では更新日時を「今日」にするので Today グループに入る。
function activityEntry(
  sessionId: string,
  workspaceCwd: string,
  extra: Partial<DaemonSessionSummary> = {},
): ActivityEntry {
  const session = {
    sessionId,
    workspaceCwd,
    displayName: sessionId,
    updatedAt: localDay(0),
    ...extra,
  } as DaemonSessionSummary;
  return { key: JSON.stringify([workspaceCwd, sessionId]), session };
}

// 【補足】ローカル時刻で「今日から offset 日後の正午」の ISO 文字列を返す。正午にするのは、
// タイムゾーン差で日付境界をまたいで別グループに入ってしまうのを避けるため。
function localDay(offset: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date.toISOString();
}

// 【補足】描画中のワークスペースセクションの cwd 一覧。空配列なら「ワークスペース表示ではない（日付モード）」。
function workspaceCwds(): string[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-sidebar-workspace]'),
  ).map((row) => row.getAttribute('data-sidebar-workspace') ?? '');
}

// 【補足】以下はメニュー操作ヘルパー。「Display options」ボタンでメニューを開き、
// 「Group by」/「Workspace」サブメニューは ArrowRight キーで開いて（Radix のメニュー仕様）、
// menuitemradio（ラジオ選択肢）をクリックする。メニューはポータルで document.body 直下に描画されるので
// container ではなく document.body から探している。
async function openDisplayMenu(): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Display options"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    clickSidebarElement(trigger!, true);
    await Promise.resolve();
  });
}

async function openGroupBy(): Promise<void> {
  await openDisplayMenu();
  const trigger = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Group by'));
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
}

async function selectGroupBy(label: string): Promise<void> {
  await openGroupBy();
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ).find((candidate) => candidate.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    clickSidebarElement(item!, true);
    await Promise.resolve();
  });
  await flushSidebar();
}

async function selectWorkspaceFilter(label: string): Promise<void> {
  await openDisplayMenu();
  const trigger = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Workspace'));
  expect(trigger).toBeDefined();
  await act(async () => {
    trigger!.focus();
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await Promise.resolve();
  });
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ).find((candidate) => candidate.textContent === label);
  expect(item).toBeDefined();
  await act(async () => {
    clickSidebarElement(item!, true);
    await Promise.resolve();
  });
  await flushSidebar();
}

// 【補足】毎回、既定の機能構成・空のセッション/アクティビティ・初期化済みモックから始める。
// afterEach では document.body も空にして、ポータルに残ったメニュー要素を次のテストに持ち越さない。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  workspace.baseUrl = '';
  active.sessions = [];
  active.data = [];
  active.loading = false;
  active.error = null;
  activity.entries = [];
  activity.open = false;
  activity.loading = false;
  activity.unavailable = false;
  activity.hasMore = false;
  activity.retry.mockClear();
  onLoadSession.mockClear();
  workspaceActions.updateSessionOrganization.mockReset().mockResolvedValue({});
  workspace.client.getWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
  workspace.client.setWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('WebShellSidebar session grouping', () => {
  // 【補足】localStorage で日付モードを保存済みの状態から描画し、次を確認する:
  //   1. アクティビティ取得が開始され（activity.open）、ワークスペースセクションは出ない
  //   2. Today グループに 2 つのワークスペースのセッション（alpha, beta）が通常行（More actions 付き）で並ぶ
  //   3. ピン留め・スケジュール実行（scheduled_task_run:）・音声（realtime_voice:）・チャネル由来は Today から除外
  //      （それぞれ専用セクションで扱うため）
  //   4. 外側の Pinned セクションと最近のセッション欄は残り、「全ワークスペースを折りたたむ」ボタンは出ない
  //   5. 検索ダイアログで選んだ結果は onLoadSession(sessionId, workspaceCwd) で開かれる
  it('renders cross-workspace date groups with full rows and preserves search and outer sections', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_source_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const pinned = activityEntry('pinned', '/tmp/project', {
      isPinned: true,
    });
    activity.entries = [
      activityEntry('alpha', '/tmp/project'),
      activityEntry('beta', '/tmp/second', {
        updatedAt: localDay(0),
        parentSessionId: 'parent',
      }),
      pinned,
      activityEntry('scheduled', '/tmp/project', {
        sourceType: 'default',
        sourceId: 'scheduled_task_run:job',
      }),
      activityEntry('voice', '/tmp/project', {
        sourceId: 'realtime_voice:call',
      }),
      activityEntry('channel', '/tmp/project', { sourceType: 'channel' }),
    ];
    active.sessions = [pinned.session];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(true);
    expect(workspaceCwds()).toEqual([]);
    const today = container.querySelector<HTMLElement>(
      'section[aria-label="Today"]',
    );
    expect(today?.textContent).toContain('alpha');
    expect(today?.textContent).toContain('beta');
    expect(today?.textContent).not.toContain('pinned');
    expect(today?.textContent).not.toContain('scheduled');
    expect(today?.textContent).not.toContain('voice');
    expect(today?.textContent).not.toContain('channel');
    expect(
      today?.querySelector('button[aria-label="More actions"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Pinned');
    expect(
      container.querySelector('[data-testid="recent-sessions"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Collapse all workspaces"]'),
    ).toBeNull();

    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    await act(async () => search.click());
    const result = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="session-search-result"]',
    )!;
    await act(async () => result.click());
    expect(onLoadSession.mock.calls[0]?.slice(0, 2)).toEqual([
      'search-hit',
      '/tmp/project',
    ]);
  });

  // 【補足】メニューから Activity date → Workspace と切り替え、表示の入れ替わり
  // （ワークスペース数バッジ「2 workspaces」や「Recent conversations」見出しの有無）と、
  // 選択が localStorage に保存されること、戻すとアクティビティ取得が止まること（activity.open=false）を確認する。
  it('switches modes, persists the choice, and restores workspace sections', async () => {
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).not.toBeNull();
    await selectGroupBy('Activity date');
    expect(workspaceCwds()).toEqual([]);
    expect(activity.open).toBe(true);
    expect(container.textContent).toContain('Recent conversations');
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Workspaces',
      ),
    ).toBeUndefined();
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).toBeNull();
    expect(
      localStorage.getItem(
        `web-shell:session-group-by:${window.location.origin}`,
      ),
    ).toBe('activityDate');
    await selectGroupBy('Workspace');
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    expect(activity.open).toBe(false);
    expect(container.textContent).not.toContain('Recent conversations');
    expect(
      container.querySelector('span[aria-label="2 workspaces"]'),
    ).not.toBeNull();
  });

  // 【補足】ワークスペースが 1 つだけで他の表示オプションが無くても、Display options メニューに
  // Group by が出て日付モードに切り替えられること（メニュー自体が省略されない）。
  it('offers grouping with one workspace and no other optional display features', async () => {
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.slice(0, 1),
    };
    workspace.capabilities = connection.capabilities;
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    await selectGroupBy('Activity date');
    expect(workspaceCwds()).toEqual([]);
    expect(container.textContent).toContain('alpha');
  });

  // 【補足】日付グループから「ピン留め済み」を除外する判定に、サーバー側の元の状態だけでなく
  // 楽観的更新（optimistic update: サーバー応答前に UI を先に変える手法）の状態も使うことを検証する。
  // 手順:
  //   1. updateSessionOrganization（ピン留め保存 API）を、resolve を外から呼ぶまで完了しない Promise にする
  //   2. candidate の Pin を押す → 応答前でも Today から消える（楽観的にピン留め扱い）
  //   3. サーバー側データを isPinned=true に更新してから保存を完了させる
  //   4. Unpin を押す → 応答前でも Today に戻る。データを false に更新して完了させても Today に残る
  // 無いと困ること: ピン操作の直後に行が二重表示されたり、一瞬消えて戻るなどのちらつきが起きる。
  it('applies original and optimistic pin state before date filtering', async () => {
    const organizationWrites: Array<() => void> = [];
    workspaceActions.updateSessionOrganization.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          organizationWrites.push(resolve);
        }),
    );
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const candidate = activityEntry('candidate', '/tmp/project');
    const originalPinned = activityEntry('original-pinned', '/tmp/project', {
      isPinned: true,
    });
    activity.entries = [candidate, originalPinned];
    active.sessions = [candidate.session, originalPinned.session];
    active.data = active.sessions;
    const setCandidatePinned = (pinned: boolean) => {
      const update = (session: DaemonSessionSummary) =>
        session.sessionId === 'candidate'
          ? { ...session, isPinned: pinned }
          : session;
      activity.entries = activity.entries.map((entry) => ({
        ...entry,
        session: update(entry.session),
      }));
      active.sessions = active.sessions.map(update);
      active.data = active.sessions;
      renderSidebar();
    };
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).not.toContain('original-pinned');

    const pin = container.querySelector<HTMLButtonElement>(
      'section[aria-label="Today"] button[aria-label="Pin"]',
    )!;
    await act(async () => pin.click());
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent ?? '',
    ).not.toContain('candidate');
    expect(organizationWrites).toHaveLength(1);
    setCandidatePinned(true);
    organizationWrites[0]!();
    await flushSidebar();

    const unpin = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Unpin"]',
      ),
    ).find((button) =>
      button
        .closest('[class*="sessionRow"]')
        ?.textContent?.includes('candidate'),
    )!;
    await act(async () => unpin.click());
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
    expect(organizationWrites).toHaveLength(2);
    setCandidatePinned(false);
    organizationWrites[1]!();
    await flushSidebar();
    expect(
      container.querySelector('section[aria-label="Today"]')?.textContent,
    ).toContain('candidate');
  });

  // 【補足】「実行完了（Finished）」通知の対象を、日付モードで実際に描画されるセッションに限ることを検証する。
  // hasActivePrompt（応答生成中）が true → false に変わると完了とみなされ、折りたたみレールのホームボタンの
  // aria-label に「Finished」が付く。チャネル由来のセッション（日付グループに出ない）では付かず、
  // 通常セッションでは付くことを確認する。見えていないセッションの完了でユーザーを惑わせないため。
  it('tracks completion only for sessions rendered in date mode', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_source_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    const channel = activityEntry('channel', '/tmp/project', {
      sourceType: 'channel',
      hasActivePrompt: true,
    });
    activity.entries = [channel];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    activity.entries = [
      {
        ...channel,
        session: { ...channel.session, hasActivePrompt: false },
      },
    ];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    const homeTrigger = container.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeTrigger.getAttribute('aria-label')).not.toContain('Finished');

    const ordinary = activityEntry('ordinary', '/tmp/project', {
      hasActivePrompt: true,
    });
    activity.entries = [ordinary];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    activity.entries = [
      {
        ...ordinary,
        session: { ...ordinary.session, hasActivePrompt: false },
      },
    ];
    renderSidebar({ collapsed: true, layout: 'rail' });
    await flushSidebar();
    expect(homeTrigger.getAttribute('aria-label')).toContain('Finished');
  });

  // 【補足】ワークスペース表示で「Workspaces」セクションを折りたたんだ状態（localStorage に保存）のまま
  // 日付モードにしても、日付グループが hidden の中に隠れず表示されること（折りたたみ状態の持ち越し防止）。
  it('keeps date groups visible when the workspace section was collapsed', async () => {
    localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    const today = container.querySelector<HTMLElement>(
      'section[aria-label="Today"]',
    );
    expect(today).not.toBeNull();
    expect(today!.closest('[hidden]')).toBeNull();
    expect(container.textContent).toContain('Recent conversations');
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Workspaces',
      ),
    ).toBeUndefined();
  });

  // 【補足】以降はフォールバック条件の検証。日付モードが保存されていても、使えない状況では
  // ワークスペース表示に戻し、アクティビティ取得もせず、メニューから Group by を隠す。
  // この it: 表示対象に未信頼（trusted=false）のワークスペースがある場合。未信頼ワークスペースの
  // セッションを横断一覧に混ぜないため【推測】。
  it('falls back to Workspace when a visible workspace is untrusted', async () => {
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry, index) => ({
        ...entry,
        trusted: index === 0,
      })),
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  // 【補足】デーモンが 'workspace_qualified_rest_core'（ワークスペースを指定してセッションを操作できる REST API）
  // に対応していない場合。横断一覧から別ワークスペースのセッションを操作できないためフォールバックする。
  it('falls back when organized sessions lack qualified REST support', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'workspace_qualified_rest_core',
      ),
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  // 【補足】ホームの出所切替タブ（セッション / Channels）で Channels を選んだ場合。最初は日付モードで
  // 取得中だが、タブを Enter キーで切り替えると取得を止めてワークスペース表示に戻る。
  it('falls back when the home source switch selects channels', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_source_metadata',
        'channel_management',
      ],
    };
    workspace.capabilities = connection.capabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    activity.entries = [activityEntry('alpha', '/tmp/project')];
    renderSidebar();
    await flushSidebar();
    expect(activity.open).toBe(true);
    const channelTab = Array.from(
      container.querySelectorAll<HTMLElement>('[role="tab"]'),
    ).find((tab) => tab.textContent === 'Channels')!;
    await act(async () => {
      channelTab.focus();
      channelTab.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });
    await flushSidebar();
    expect(channelTab.getAttribute('aria-selected')).toBe('true');
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });

  // 【補足】3 つのスコープでのフォールバックを順に確認する:
  //   1. activePage='channels'（rail レイアウトのチャネルページ）
  //   2. managedWorkspaces（ホスト側が管理するワークスペース一覧を差し込む埋め込み形態）がある場合
  //   3. ワークスペースフィルターで「No workspace」（ワークスペースなし）を選んだ場合
  it('falls back for channel, managed, and empty project scopes', async () => {
    const scopedCapabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_source_metadata',
        'channel_management',
      ],
    };
    connection.capabilities = scopedCapabilities;
    workspace.capabilities = scopedCapabilities;
    localStorage.setItem(
      `web-shell:session-group-by:${window.location.origin}`,
      'activityDate',
    );
    renderSidebar({ activePage: 'channels', layout: 'rail' });
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);

    renderSidebar({
      activePage: 'home',
      managedWorkspaces: <div>Managed sessions</div>,
    });
    await flushSidebar();
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual(['/tmp/project', '/tmp/second']);

    connection.capabilities = scopedCapabilities;
    workspace.capabilities = scopedCapabilities;
    renderSidebar({ activePage: 'home', managedWorkspaces: undefined });
    await flushSidebar();
    await selectWorkspaceFilter('No workspace');
    expect(activity.open).toBe(false);
    expect(workspaceCwds()).toEqual([]);
    await openDisplayMenu();
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.startsWith('Group by')),
    ).toBe(false);
  });
});
