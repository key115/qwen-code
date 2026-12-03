// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  installSidebarDomShims,
  makeSidebarSession,
  resolveWebShellSessions,
} from '../../test/sidebarHarness';
import { setLivePresence } from '../../live/live-presence';
import sidebarStyles from './WebShellSidebar.module.css';
import workspaceStyles from './WorkspaceSection.module.css';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）のサイドバー WebShellSidebar を jsdom 上で
// 実際に描画し、複数ワークスペース（multi-workspace）環境での振る舞いをまとめて検証する巨大な結合テスト。
// ファイル名は workspace-removal だが、ワークスペース削除だけでなく、Split View への追加、
// ロック表示（lockedWorkspaceCwd）、アーカイブ、Tasks/Channels 切り替え、Live（音声）行、
// No workspace（standalone）セッション、ゴールマーカー、ステータスドット等も扱う。
// 用語: primary = デーモン接続が束縛されている既定ワークスペース（/tmp/project）、
//   secondary = 追加登録された信頼済みワークスペース（/tmp/other）、
//   untrusted = 未信頼ワークスペース（/tmp/danger。操作を極力出さない）。
// デーモン（daemon）が capabilities.features で公開する機能フラグにより、UI のボタン/メニュー項目の
// 表示可否が変わる点が多くのテストの主題。対象実装: ./WebShellSidebar.tsx と ./WorkspaceSection.tsx 等。

// This suite keeps the module-scoped fixtures (instead of vi.hoisted) because
// its catalog mock also carries the custom client and listener registry; the
// vi.mock factories are only reached through the static import above, so every
// fixture read in a factory body must be deferred to render time.
//
// 日本語
// このスイートは vi.hoisted ではなくモジュールスコープのフィクスチャ（fixture）を使う。
// カタログのモックが独自クライアントとリスナー登録簿（listener registry）も抱えているため。
// vi.mock のファクトリは上の静的 import 経由でしか到達しないので、ファクトリ本体で読む
// フィクスチャは必ず描画時まで読み出しを遅延させる（アロー関数の中で参照する）こと。
// 【補足】vi.mock は Java の Mockito と違い「モジュール単位の差し替え」で、ファイル先頭へ
// 巻き上げ（hoist）られる。ファクトリ実行時点で未初期化の変数を触ると TDZ エラーになるため、
// `() => connection` のように関数で包んで参照を遅らせている。
const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  includePageData: false,
  connection: {
    capabilities: undefined,
    sessionContext: undefined,
    supportedCommands: undefined,
  },
});
const {
  connection,
  active,
  archived,
  actions: sessionActions,
  refreshSessionCatalogQueries,
} = mocks;

// 【補足】以下はデーモン SDK クライアントのメソッドを表す vi.fn() モック群。
// workspaceByCwd(cwd) が返すワークスペース別クライアントに埋め込まれ、各テストで
// 「どのワークスペース宛てに何が呼ばれたか（呼ばれなかったか）」を検証するのに使う。
const listWorkspaceSessions = vi.fn().mockResolvedValue([]);
const archiveSessionsData = vi.fn().mockResolvedValue({
  archived: [],
  alreadyArchived: [],
  notFound: [],
  errors: [],
});
const unarchiveSessionsData = vi.fn().mockResolvedValue({
  unarchived: [],
  alreadyActive: [],
  notFound: [],
  errors: [],
});
const deleteSessionsData = vi.fn().mockResolvedValue({
  removed: [],
  notFound: [],
  errors: [],
});
const updateSessionOrganization = vi.fn().mockResolvedValue({});
const updateSessionMetadata = vi.fn().mockResolvedValue({});
const exportSession = vi.fn();
const exportArchivedSession = vi.fn();
// 【補足】useSessions フックの代役。archiveState が 'archived' ならアーカイブ一覧、
// それ以外はアクティブ一覧（createSidebarMocks が作る共有オブジェクト）を返す。
const useSessions = vi.fn(
  (options?: { archiveState?: string; sourceType?: string; group?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
);
// 【補足】useChannels（チャネル = DingTalk/Feishu 等の外部チャット連携）フックが返す状態。
// setChannelCatalog() などでテストごとに中身を書き換える可変オブジェクト。
const channelState = {
  error: undefined as Error | undefined,
  data: undefined as
    | {
        catalog: Array<{
          type: string;
          displayName: string;
          manageable: boolean;
          fields: [];
        }>;
        snapshot: { revision: string; instances: Record<string, unknown> };
      }
    | undefined,
  catalog: [] as Array<{
    type: string;
    displayName: string;
    manageable: boolean;
    fields: [];
  }>,
  channels: {} as Record<string, unknown>,
  reload: vi.fn().mockResolvedValue(undefined),
};
const useChannels = vi.fn((_options?: unknown) => channelState);
const invalidateSessionCatalog = vi.fn();
const refreshWorkspaceSessionCatalog = vi.fn();
const renameSessionCatalog = vi.fn();
const useSessionCatalogPollingSpy = vi.fn();
const listStandaloneSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions: [] });
const catalogListeners = new Set<(workspaceCwd: string) => void>();
// Module-level so every render sees the same controller object: the
// sidebar's useLayoutEffect depends on it, and a fresh literal per render
// re-runs the effect (extra refreshQueries) on each render.
// 【訳】モジュールレベルに置くことで、どの描画でも同じコントローラーオブジェクトが見える。
// サイドバーの useLayoutEffect はこれに依存しているため、描画ごとに新しいリテラルを作ると
// 毎回エフェクトが再実行されてしまう（余計な refreshQueries が走る）。
// 【補足】各メソッドはスパイを呼んだうえで catalogListeners に通知し、下の
// useSessionCatalogQuery(ies) モックに「そのワークスペースの一覧を再取得せよ」と伝える。
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: (workspaceCwd: string) => {
    invalidateSessionCatalog(workspaceCwd);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  refreshWorkspace: (workspaceCwd: string) => {
    refreshWorkspaceSessionCatalog(workspaceCwd);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  renamed: (workspaceCwd: string, sessionId: string, displayName: string) => {
    renameSessionCatalog(workspaceCwd, sessionId, displayName);
    for (const listener of catalogListeners) listener(workspaceCwd);
  },
  // These tests render pages straight from listWorkspaceSessions, so the
  // store-owned pin toggle has no loaded catalog pages to patch.
  // 【訳】これらのテストは listWorkspaceSessions から直接ページを描画するので、
  // ストア管理のピン留め切り替えがパッチすべき読み込み済みカタログページは存在しない。
  toggleSessionPinned: vi.fn(),
};

// 【補足】useWorkspace() が返すワークスペース状態のモック。baseUrl が現在のページと異なると
// 「リモート（SSH 等）ワークスペース」扱いになる。client.workspaceByCwd(cwd) は
// ワークスペース修飾付き（workspace-qualified）REST クライアントを返す。
const workspace = {
  baseUrl: '',
  capabilities: undefined as
    | {
        qwenCodeVersion: string;
        features: string[];
        workspaceCwd?: string;
        workspaces?: DaemonWorkspaceCapability[];
      }
    | undefined,
  client: {
    listStandaloneSessionsPage,
    listWorkspaceSessionsPage,
    archiveStandaloneSessions: archiveSessionsData,
    unarchiveStandaloneSessions: unarchiveSessionsData,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessions,
      // The header actions poll git; answer as a non-git workspace.
      // 【訳】ヘッダーのアクションが git 状態をポーリングするので、git でないワークスペースとして応答する。
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      workspaceChannelTypes: vi.fn().mockResolvedValue([]),
      workspaceChannels: vi
        .fn()
        .mockResolvedValue({ revision: '0', instances: {} }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession,
      updateSessionMetadata,
    })),
  },
  refreshCapabilities: vi.fn(),
};
// 【補足】useWorkspaceActions()（ワークスペースの追加/更新/削除、グループ作成）のモック。
const workspaceActions = {
  addWorkspace: vi.fn(),
  updateWorkspace: vi.fn(),
  removeWorkspace: vi.fn(),
  listSessionGroups: vi.fn(),
  createSessionGroup: vi.fn(),
};

// 【補足】daemon-react-sdk の各フックを上で定義したモックへ差し替える。
// 実際のデーモン（HTTP/WebSocket サーバー）を立てずにサイドバーだけを検証するため。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => connection,
  useActions: () => sessionActions,
  useStreamingState: () => 'idle',
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: (options?: {
    archiveState?: string;
    sourceType?: string;
    group?: string;
  }) => useSessions(options),
  useChannels: (...args: unknown[]) => useChannels(...args),
}));

// 【補足】セッションカタログ（セッション一覧の取得・キャッシュ層）のフックを簡易実装で置き換える。
// 本物はストアやポーリングを持つが、ここでは React state + listWorkspaceSessions 呼び出しで
// 最小限に再現し、catalogListeners 経由の再読み込み通知にも反応させる。
vi.mock('../../session-catalog/session-catalog-hooks', () => {
  return {
    useWebShellSessions: (options?: {
      enabled?: boolean;
      archiveState?: string;
      sourceType?: string;
    }) => {
      const state = useSessions(options);
      const catalogQuery = {
        routeKind: 'legacy',
        workspaceCwd: connection.workspaceCwd,
        options,
      };
      return resolveWebShellSessions(
        state,
        options?.enabled !== false,
        catalogQuery,
      );
    },
    useSessionCatalogController: () => sessionCatalogController,
    useSessionCatalogPolling: (...args: unknown[]) =>
      useSessionCatalogPollingSpy(...args),
    useSessionCatalogQuery: (
      client: typeof workspace.client,
      query: { workspaceCwd: string; options?: Record<string, unknown> },
      options: { autoLoad?: boolean; enabled?: boolean },
    ) => {
      const [snapshot, setSnapshot] = React.useState({
        sessions: [] as DaemonSessionSummary[],
        loading: false,
        error: undefined as Error | undefined,
      });
      const reload = React.useCallback(async () => {
        const sessions = await client
          .workspaceByCwd(query.workspaceCwd)
          .listWorkspaceSessions(query.options);
        setSnapshot({ sessions, loading: false, error: undefined });
        return { sessions };
      }, [client, query.options, query.workspaceCwd]);
      React.useEffect(() => {
        if (options.enabled === false || !options.autoLoad) return;
        void reload().catch((error: Error) => {
          setSnapshot((current) => ({ ...current, loading: false, error }));
        });
      }, [options.autoLoad, options.enabled, reload]);
      React.useEffect(() => {
        if (options.enabled === false) return;
        const listener = (workspaceCwd: string) => {
          if (workspaceCwd === query.workspaceCwd) void reload();
        };
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      }, [options.enabled, query.workspaceCwd, reload]);
      return { ...snapshot, reload };
    },
    useSessionCatalogQueries: (
      client: typeof workspace.client,
      queries: Array<{
        workspaceCwd: string;
        options?: Record<string, unknown>;
      }>,
      options: { autoLoad?: boolean; enabled?: boolean },
    ) => {
      const [snapshots, setSnapshots] = React.useState<
        Array<{
          page?: { sessions: DaemonSessionSummary[] };
          loading: boolean;
          stale: boolean;
          error?: Error;
        }>
      >([]);
      const reload = React.useCallback(async () => {
        if (options.enabled === false || !options.autoLoad) {
          setSnapshots([]);
          return;
        }
        setSnapshots(queries.map(() => ({ loading: true, stale: true })));
        const next = await Promise.all(
          queries.map(async (query) => {
            try {
              const sessions = await client
                .workspaceByCwd(query.workspaceCwd)
                .listWorkspaceSessions(query.options);
              return { page: { sessions }, loading: false, stale: false };
            } catch (error) {
              return {
                loading: false,
                stale: true,
                error:
                  error instanceof Error ? error : new Error(String(error)),
              };
            }
          }),
        );
        setSnapshots(next);
      }, [client, options.autoLoad, options.enabled, queries]);
      React.useEffect(() => {
        void reload();
      }, [reload]);
      React.useEffect(() => {
        if (options.enabled === false) return;
        const listener = (workspaceCwd: string) => {
          if (queries.some((query) => query.workspaceCwd === workspaceCwd)) {
            void reload();
          }
        };
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      }, [options.enabled, queries, reload]);
      return snapshots;
    },
  };
});

// 【補足】モック登録後に動的 import（トップレベル await）で読み込む。ESM では静的 import が
// 先に評価されるため、モック適用済みのモジュールを確実に受け取る目的でこの順序にしている。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
type WorkspaceManagementTarget =
  import('./WebShellSidebar').WorkspaceManagementTarget;
const { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } = await import(
  './collapsedSessionSections'
);

installSidebarDomShims();

// 【補足】テスト既定の capabilities。primary（信頼済み・削除不可）、secondary（信頼済み・削除可）、
// untrusted（未信頼・削除可）の 3 ワークスペースを持つ。`satisfies` は型チェックだけ行い、
// 推論された具体的な型（リテラル型）は保ったままにする TypeScript の構文（Java にはない）。
const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_runtime_removal',
    'session_archive',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_source_metadata',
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
      id: 'secondary',
      cwd: '/tmp/other',
      primary: false,
      trusted: true,
      removable: true,
    },
    {
      id: 'untrusted',
      cwd: '/tmp/danger',
      primary: false,
      trusted: false,
      removable: true,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;

let renderedSidebarProps: Parameters<typeof renderSidebar>[0];
let archiveSettingsOpen = false;

// 【補足】サイドバーを I18nProvider（英語）で包んで描画するヘルパー。overrides で props を差し替える。
// 渡した props は renderedSidebarProps に保存され、openArchiveSettings() の再描画で再利用される。
// act() は React の更新を同期的に確定させるテスト用 API（これが無いと DOM 反映前に検証してしまう）。
function renderSidebar(
  overrides: {
    layout?: Parameters<typeof WebShellSidebar>[0]['layout'];
    activePage?: Parameters<typeof WebShellSidebar>[0]['activePage'];
    primaryNav?: Parameters<typeof WebShellSidebar>[0]['primaryNav'];
    selectedWorkspaceCwd?: string;
    onSelectWorkspace?: (cwd: string | undefined) => void;
    onError?: (error: unknown, message: string) => void;
    onOpenGoals?: () => void;
    onOpenWorkflows?: () => void;
    onOpenWorkspaceManagement?: (
      target: WorkspaceManagementTarget,
      workspaceCwd: string,
    ) => void;
    workspaceOverview?:
      | false
      | {
          items?: readonly (
            | 'mcp'
            | 'skills'
            | 'extensions'
            | 'channels'
            | 'context'
            | 'hooks'
          )[];
        };
    onNewWorktreeSession?: (cwd?: string) => void;
    onOpenAddWorkspace?: () => void;
    onOpenWorkspacesOverview?: () => void;
    footer?: Parameters<typeof WebShellSidebar>[0]['footer'];
    onNewSession?: (workspaceCwd?: string) => boolean;
    onNewStandaloneSession?: () => Promise<boolean> | boolean;
    standaloneSessionsReloadToken?: number;
    onLoadSession?: (sessionId: string, workspaceCwd?: string) => void;
    onAddSessionToSplitView?: (sessionId: string) => void;
    canOpenSplitView?: boolean;
    splitSessionIds?: readonly string[];
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    workspaces?: DaemonWorkspaceCapability[];
    lockedWorkspaceCwd?: string;
    lockedWorkspace?: {
      render?: (workspace: DaemonWorkspaceCapability) => ReactNode;
    };
    showSessionSourceSwitch?: boolean;
    showLive?: boolean;
    projectFeaturesEnabled?: boolean;
    sessionActions?: {
      items?: readonly (
        | 'pin'
        | 'archive'
        | 'details'
        | 'rename'
        | 'group'
        | 'export'
        | 'delete'
        | 'split'
      )[];
      inlineItems?: readonly ('pin' | 'rename' | 'export' | 'delete')[];
    };
  } = {},
) {
  renderedSidebarProps = overrides;
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          archivedSessionsTarget={
            archiveSettingsOpen ? archivedSessionsTarget : null
          }
          layout={overrides.layout}
          activePage={overrides.activePage}
          primaryNav={overrides.primaryNav}
          collapsed={false}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={overrides.onOpenWorkflows ?? (() => {})}
          onOpenGoals={overrides.onOpenGoals ?? (() => {})}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onAddSessionToSplitView={overrides.onAddSessionToSplitView}
          canOpenSplitView={overrides.canOpenSplitView}
          splitSessionIds={overrides.splitSessionIds}
          onNewSession={overrides.onNewSession ?? (() => false)}
          onNewStandaloneSession={overrides.onNewStandaloneSession}
          standaloneSessionsReloadToken={
            overrides.standaloneSessionsReloadToken
          }
          onLoadSession={overrides.onLoadSession ?? (() => {})}
          onLoadStandaloneSession={overrides.onLoadStandaloneSession}
          onStandaloneNotice={overrides.onStandaloneNotice}
          onError={overrides.onError ?? (() => {})}
          selectedWorkspaceCwd={overrides.selectedWorkspaceCwd}
          onSelectWorkspace={overrides.onSelectWorkspace}
          onOpenAddWorkspace={overrides.onOpenAddWorkspace}
          onOpenWorkspacesOverview={overrides.onOpenWorkspacesOverview}
          footer={overrides.footer}
          onOpenWorkspaceManagement={overrides.onOpenWorkspaceManagement}
          workspaceOverview={overrides.workspaceOverview}
          onNewWorktreeSession={overrides.onNewWorktreeSession}
          workspaces={overrides.workspaces}
          lockedWorkspaceCwd={overrides.lockedWorkspaceCwd}
          lockedWorkspace={overrides.lockedWorkspace}
          showSessionSourceSwitch={overrides.showSessionSourceSwitch}
          showLive={overrides.showLive}
          projectFeaturesEnabled={overrides.projectFeaturesEnabled}
          sessionActions={overrides.sessionActions}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】以下は DOM 操作の小さなヘルパー群。aria-label やテキストでボタン/メニュー項目を探す。
// workspaceAction(cwd): 指定ワークスペース行の「Workspace actions」（…メニュー）ボタンを返す。
function workspaceAction(cwd: string): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Workspace actions"]',
    ),
  ).find((button) =>
    button.parentElement?.parentElement?.textContent?.includes(
      cwd.split('/').at(-1)!,
    ),
  );
}

function menuItemLabels(): string[] {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).map((item) => item.textContent ?? '');
}

// 【補足】Radix UI のメニューは pointerdown で開くため、pointer イベント込みでクリックを模擬する。
function click(element: HTMLElement): void {
  clickSidebarElement(element, true);
}

// 【補足】「Display options」メニュー → 「Workspace」サブメニュー → 指定ラベルの項目を選ぶ。
async function selectSidebarWorkspaceFilter(label: string): Promise<void> {
  const display = container.querySelector<HTMLElement>(
    'button[aria-label="Display options"]',
  );
  expect(display).not.toBeNull();
  await act(async () => click(display!, true));
  const workspaceTrigger = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.startsWith('Workspace'));
  expect(workspaceTrigger).toBeDefined();
  await act(async () => {
    workspaceTrigger!.focus();
    workspaceTrigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
  });
  const option = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ).find((item) => item.textContent === label);
  expect(option).toBeDefined();
  await act(async () => click(option!, true));
  await act(async () => {
    await Promise.resolve();
  });
}

// 【補足】React 管理下の input に値を入れるためのイディオム。value の setter をプロトタイプから
// 直接呼び、input イベントを発火させる（単に input.value = ... では React が変更を検知しない）。
function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// 【補足】ワークスペースのセクションが閉じていれば開き、Promise を数回 flush して非同期読み込みを待つ。
async function ensureWorkspaceExpanded(name: string): Promise<void> {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent?.includes(name));
  expect(button).toBeDefined();
  if (button?.getAttribute('aria-expanded') !== 'true') {
    await act(async () => {
      click(button);
      await Promise.resolve();
      await Promise.resolve();
    });
  } else {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
}

const expandWorkspace = ensureWorkspaceExpanded;

function archiveButtonFor(label: string): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Archive"]',
    ),
  ).find((button) =>
    button.closest('[role="button"]')?.textContent?.includes(label),
  );
}

// 【補足】設定画面のアーカイブ一覧（archivedSessionsTarget へポータル描画される）を開いた状態で再描画する。
async function openArchiveSettings(): Promise<void> {
  archiveSettingsOpen = true;
  renderSidebar(renderedSidebarProps);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(
    archivedSessionsTarget.querySelector('[class*="archivedList"]'),
  ).not.toBeNull();
}

// 【補足】セッション一覧上部のタブ（Tasks = 通常タスク / Channels = チャネル経由）を切り替える。
async function switchSessionSource(
  label: 'Tasks' | 'Channels',
): Promise<HTMLButtonElement> {
  const tab = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
  ).find((button) => button.textContent?.trim() === label);
  expect(tab).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
    tab!.click();
    await Promise.resolve();
  });
  return tab!;
}

// 【補足】channel_management と session_organization（グループ化）機能を有効化した capabilities に差し替える。
function enableChannelOrganization(): void {
  const channelCapabilities = {
    ...capabilities,
    features: [
      ...capabilities.features,
      'channel_management',
      'session_organization',
    ],
  };
  connection.capabilities = channelCapabilities;
  workspace.capabilities = channelCapabilities;
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [],
    colorOptions: [],
  });
}

// 【補足】DingTalk と Feishu のチャネルが各 1 件接続済みというカタログを用意する。
function setChannelCatalog(): void {
  channelState.catalog = [
    {
      type: 'dingtalk',
      displayName: 'DingTalk',
      manageable: true,
      fields: [],
    },
    {
      type: 'feishu',
      displayName: 'Feishu',
      manageable: true,
      fields: [],
    },
  ];
  channelState.channels = {
    'ding-one': {
      name: 'ding-one',
      config: { type: 'dingtalk' },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'connected' },
    },
    'feishu-one': {
      name: 'feishu-one',
      config: { type: 'feishu' },
      secrets: {},
      startsWithServe: false,
      runtime: { state: 'connected' },
    },
  };
  channelState.data = {
    catalog: channelState.catalog,
    snapshot: { revision: '1', instances: channelState.channels },
  };
}

// 【補足】直近の listSessionGroups 呼び出しの Promise を待ち、グループカタログを確定（settle）させる。
async function settleGroupsCatalog(): Promise<void> {
  await act(async () => {
    await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
    await Promise.resolve();
  });
}

async function openSessionSearch(): Promise<HTMLInputElement> {
  const searchButton = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button'),
  ).find((button) => button.getAttribute('aria-label') === 'Search sessions');
  expect(searchButton).toBeDefined();
  await act(async () => {
    click(searchButton!);
    await Promise.resolve();
  });
  const input = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input[aria-label="Search sessions"]',
  );
  expect(input).not.toBeNull();
  return input!;
}

// 【補足】指定ラベルを含むセッション行の「More actions」（…）ボタン / インラインボタンを探す。
function sessionAction(label: string): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    ),
  ).find((button) =>
    button
      .closest<HTMLElement>('[class*="sessionRow"]')
      ?.textContent?.includes(label),
  );
}

function inlineSessionAction(
  label: string,
  action: string,
): HTMLButtonElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      `button[aria-label="${action}"]`,
    ),
  ).find((button) =>
    button
      .closest<HTMLElement>('[class*="sessionRow"]')
      ?.textContent?.includes(label),
  );
}

// 【補足】セッション行の … メニューを開き、項目を選ぶ / 項目要素を返す / 全項目ラベルを返す。
async function selectSessionMenuItem(
  label: string,
  itemLabel: string,
): Promise<void> {
  const item = await openSessionMenuItem(label, itemLabel);
  await act(async () => {
    click(item);
    await Promise.resolve();
  });
}

async function openSessionMenuItem(
  label: string,
  itemLabel: string,
): Promise<HTMLElement> {
  const trigger = sessionAction(label);
  expect(trigger).toBeDefined();
  await act(async () => {
    click(trigger!);
    await Promise.resolve();
  });
  const item = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((candidate) => candidate.textContent?.includes(itemLabel));
  expect(item).toBeDefined();
  return item!;
}

async function openSessionMenuItems(label: string): Promise<string[]> {
  const trigger = sessionAction(label);
  expect(trigger).toBeDefined();
  await act(async () => {
    click(trigger!);
    await Promise.resolve();
  });
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).map((item) => item.textContent ?? '');
}

// 【補足】workspaceByCwd を差し替え、ワークスペースごとに異なるセッション一覧を返すようにする。
// resolve(cwd, options) で返す内容を決める。戻り値の channelCatalogCwds は、チャネルカタログを
// 取得しに行ったワークスペースを記録し「Live ワークスペースはチャネルを読まない」等の検証に使う。
function useWorkspaceSessionCatalog(
  resolve: (
    cwd: string,
    options?: { archiveState?: string; group?: string },
  ) => Promise<DaemonSessionSummary[]>,
): {
  channelCatalogCwds: string[];
} {
  const channelCatalogCwds: string[] = [];
  workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    listWorkspaceSessions: (options?: {
      archiveState?: string;
      group?: string;
    }) => {
      void listWorkspaceSessions(cwd, options);
      return resolve(cwd, options);
    },
    listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    workspaceChannelTypes: vi.fn().mockImplementation(() => {
      channelCatalogCwds.push(cwd);
      return Promise.resolve([]);
    }),
    workspaceChannels: vi.fn().mockImplementation(() => {
      channelCatalogCwds.push(cwd);
      return Promise.resolve({ revision: '0', instances: {} });
    }),
    archiveSessionsData,
    unarchiveSessionsData,
    deleteSessionsData,
    updateSessionOrganization,
    updateSessionMetadata,
    exportSession,
    exportArchivedSession,
  }));
  return { channelCatalogCwds };
}

// 【補足】ワークスペースの … メニューから「Remove workspace」を選び、確認ダイアログを開く。
function openRemoval(cwd: string): void {
  const trigger = workspaceAction(cwd);
  expect(trigger).toBeDefined();
  act(() => click(trigger!));
  const item = document.body.querySelector<HTMLDivElement>(
    `[aria-label="Remove workspace: ${cwd}"]`,
  );
  expect(item).not.toBeNull();
  act(() => click(item!));
}

function dialogButton(label: string): HTMLButtonElement {
  const button = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent === label);
  expect(button).toBeDefined();
  return button!;
}

// 【補足】各テスト前に共有モック・接続状態・localStorage を既定値へ戻す。モジュールスコープの
// 可変オブジェクトを使い回しているので、ここでのリセットが無いと前のテストの状態が漏れる。
beforeEach(() => {
  archiveSettingsOpen = false;
  setLivePresence(workspace.client as unknown as DaemonClient, undefined);
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.sessionId = null;
  connection.sessionContext = undefined;
  connection.workspaceCwd = '/tmp/project';
  connection.supportedCommands = undefined;
  connection.capabilities = capabilities;
  workspace.capabilities = capabilities;
  workspace.baseUrl = '';
  workspace.refreshCapabilities.mockReset();
  workspace.refreshCapabilities.mockResolvedValue(capabilities);
  workspace.client.workspaceByCwd.mockReset();
  workspace.client.listWorkspaceSessionsPage
    .mockReset()
    .mockResolvedValue({ sessions: [] });
  listWorkspaceSessions.mockReset();
  listWorkspaceSessions.mockResolvedValue([]);
  listStandaloneSessionsPage.mockReset();
  listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
  archiveSessionsData.mockReset();
  archiveSessionsData.mockResolvedValue({
    archived: [],
    alreadyArchived: [],
    notFound: [],
    errors: [],
  });
  unarchiveSessionsData.mockReset();
  unarchiveSessionsData.mockResolvedValue({
    unarchived: [],
    alreadyActive: [],
    notFound: [],
    errors: [],
  });
  deleteSessionsData.mockReset();
  deleteSessionsData.mockResolvedValue({
    removed: [],
    notFound: [],
    errors: [],
  });
  updateSessionOrganization.mockReset();
  updateSessionOrganization.mockResolvedValue({});
  updateSessionMetadata.mockReset();
  updateSessionMetadata.mockResolvedValue({});
  exportSession.mockReset();
  sessionActions.renameSession.mockReset();
  sessionActions.renameSession.mockResolvedValue(undefined);
  exportArchivedSession.mockReset();
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions,
    // The header actions poll git; answer as a non-git workspace so the
    // default harness exercises the known-no-branch path without warnings.
    // 【訳】ヘッダーのアクションが git をポーリングするので、git でないワークスペースとして応答し、
    // 既定のハーネスが警告なしに「ブランチ無しと分かっている」経路を通るようにする。
    workspaceGit: vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
    listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    workspaceChannelTypes: vi.fn().mockResolvedValue([]),
    workspaceChannels: vi
      .fn()
      .mockResolvedValue({ revision: '0', instances: {} }),
    archiveSessionsData,
    unarchiveSessionsData,
    deleteSessionsData,
    updateSessionOrganization,
    updateSessionMetadata,
    exportSession,
    exportArchivedSession,
  }));
  workspaceActions.createSessionGroup.mockReset();
  workspaceActions.removeWorkspace.mockReset();
  workspaceActions.removeWorkspace.mockResolvedValue({ removed: true });
  workspaceActions.addWorkspace.mockReset();
  workspaceActions.addWorkspace.mockResolvedValue({ persisted: true });
  invalidateSessionCatalog.mockReset();
  refreshWorkspaceSessionCatalog.mockReset();
  renameSessionCatalog.mockReset();
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogPollingSpy.mockReset();
  active.reload.mockReset();
  active.reload.mockResolvedValue(undefined);
  active.deleteSession.mockReset();
  active.deleteSession.mockResolvedValue(true);
  active.archiveSession.mockReset();
  active.archiveSession.mockResolvedValue(true);
  active.unarchiveSession.mockReset();
  active.unarchiveSession.mockResolvedValue(true);
  active.exportSession.mockReset();
  archived.reload.mockReset();
  archived.reload.mockResolvedValue(undefined);
  useSessions.mockClear();
  useSessions.mockImplementation((options?: { archiveState?: string }) =>
    options?.archiveState === 'archived' ? archived : active,
  );
  useChannels.mockClear();
  active.sessions.length = 0;
  active.loading = false;
  active.error = null;
  archived.sessions.length = 0;
  channelState.error = undefined;
  channelState.data = undefined;
  channelState.catalog = [];
  channelState.channels = {};
  channelState.reload.mockReset();
  channelState.reload.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】Split View（複数セッションを横並び表示する画面）への「Add to Split View」メニュー項目の
// 表示/無効化条件を検証する。上限 6 ペイン、既に開いているセッション、未信頼ワークスペース等。
describe('WebShellSidebar session split action', () => {
  // 【補足】メニュー項目を選ぶと onAddSessionToSplitView だけが呼ばれ、セッションを開く onLoadSession は呼ばれないこと。
  it('offers a dropdown-only action that adds the selected session', async () => {
    active.sessions.push({
      sessionId: 'target',
      workspaceCwd: '/tmp/project',
      displayName: 'Target session',
    });
    const onAddSessionToSplitView = vi.fn();
    const onLoadSession = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
      onLoadSession,
      sessionActions: { items: ['split'] },
    });
    await ensureWorkspaceExpanded('project');
    await selectSessionMenuItem('Target session', 'Add to Split View');
    expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith('target');
    expect(onLoadSession).not.toHaveBeenCalled();
  });

  // 【補足】小さい画面（canOpenSplitView=false）、コールバック未指定、items 許可リストに 'split' が
  // 無い場合のそれぞれで、split 項目が出ないことをパラメータ化テスト（it.each）で確認する。
  it.each([
    { label: 'small screens', canOpenSplitView: false },
    { label: 'missing callback', onAddSessionToSplitView: undefined },
    {
      label: 'action allowlist',
      sessionActions: { items: ['rename'] as const },
    },
  ])(
    'hides the split action for $label',
    async ({ label: _, ...overrides }) => {
      active.sessions.push({
        sessionId: 'target',
        workspaceCwd: '/tmp/project',
        displayName: 'Target session',
      });
      renderSidebar({
        canOpenSplitView: true,
        onAddSessionToSplitView: vi.fn(),
        ...overrides,
      });
      await ensureWorkspaceExpanded('project');
      expect(await openSessionMenuItems('Target session')).not.toContain(
        'Add to Split View',
      );
    },
  );

  // 【補足】既に 6 セッション表示中なら項目は無効化され、理由と対処を示す title が付くこと。
  it('disables adding a new session at the six-pane limit', async () => {
    active.sessions.push({
      sessionId: 'target',
      workspaceCwd: '/tmp/project',
      displayName: 'Target session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
      splitSessionIds: ['s1', 's2', 's3', 's4', 's5', 's6'],
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Target session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    // Sidebar-specific capacity message (not the overview's "select at
    // most N"): it names the cause and the remedy.
    // 【訳】サイドバー専用の上限メッセージ（概要画面の「最大 N 個選択」とは別物）で、
    // 原因と対処方法の両方を伝える。
    expect(item.title).toBe(
      'Split View already shows 6 sessions — close a pane to add another',
    );
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  // 【補足】分割画面が閉じている間は、現在表示中のセッション自身を追加できない（無効化）こと。
  it('disables adding the current session while the split is closed', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push({
      sessionId: 'current-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Current session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Current session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    expect(item.title).not.toBe('');
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  // 【補足】既に Split View に入っているセッションは重複追加できないこと。
  it('disables adding a session that is already open in the split', async () => {
    active.sessions.push({
      sessionId: 'target',
      workspaceCwd: '/tmp/project',
      displayName: 'Target session',
    });
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView,
      splitSessionIds: ['target'],
    });
    await ensureWorkspaceExpanded('project');
    const item = await openSessionMenuItem(
      'Target session',
      'Add to Split View',
    );
    expect(item.getAttribute('data-disabled')).not.toBeNull();
    expect(item.title).toBe('This session is already open in Split View');
    await act(async () => click(item));
    expect(onAddSessionToSplitView).not.toHaveBeenCalled();
  });

  // 【補足】信頼済み secondary ワークスペースのセッションも追加できること。
  it('allows sessions from a trusted secondary workspace', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary',
              workspaceCwd: cwd,
              displayName: 'Secondary',
            },
          ]
        : [],
    );
    const onAddSessionToSplitView = vi.fn();
    renderSidebar({ canOpenSplitView: true, onAddSessionToSplitView });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary', 'Add to Split View');
    expect(onAddSessionToSplitView).toHaveBeenCalledExactlyOnceWith(
      'secondary',
    );
  });

  // 【補足】secondary ワークスペースのチャネル由来セッションは Split View 対象外（Rename は出る）。
  it('does not offer secondary workspace channel sessions for split', async () => {
    enableChannelOrganization();
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-channel',
              workspaceCwd: cwd,
              displayName: 'Secondary channel',
              sourceType: 'channel',
            },
          ]
        : [],
    );
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
    });
    await switchSessionSource('Channels');
    await expandWorkspace('other');
    const items = await openSessionMenuItems('Secondary channel');
    expect(items).toContain('Rename');
    expect(items).not.toContain('Add to Split View');
  });

  // 【補足】アーカイブ済みセッションのメニューには split 項目が出ないこと。
  it('does not offer archived sessions for split', async () => {
    archived.sessions.push({
      sessionId: 'archived',
      workspaceCwd: '/tmp/project',
      displayName: 'Archived target',
    });
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
    });
    await openArchiveSettings();
    expect(await openSessionMenuItems('Archived target')).not.toContain(
      'Add to Split View',
    );
  });

  // 【補足】primary が未信頼だと、行は表示されても … メニュー自体が出ない（操作不可）こと。
  it('does not expose split for an untrusted workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    active.sessions.push({
      sessionId: 'untrusted',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted target',
    });
    renderSidebar({
      canOpenSplitView: true,
      onAddSessionToSplitView: vi.fn(),
      sessionActions: { items: ['split'] },
    });
    await ensureWorkspaceExpanded('project');
    expect(container.textContent).toContain('Untrusted target');
    expect(sessionAction('Untrusted target')).toBeUndefined();
  });
});

// 【補足】ワークスペース行の表示・メニュー・削除（removal）と、ロック表示（lockedWorkspaceCwd）時の
// セッション操作の振り分けを検証する、このファイルの中心となる describe。
// 「操作は必ずそのセッションが属するワークスペースのクライアントへ送り、primary へフォールバック
// しない」ことが繰り返し確認される（誤って別ワークスペースのセッションを消す事故を防ぐため）。
describe('WebShellSidebar workspace removal', () => {
  // 【補足】baseUrl が別オリジン（リモート）なら、全ワークスペースにリモートフォルダアイコンが付く。
  it('marks each remote workspace folder', () => {
    workspace.baseUrl = 'https://remote.example.com';

    renderSidebar();

    expect(
      container.querySelectorAll(
        '[data-testid="remote-workspace-folder-icon"]',
      ),
    ).toHaveLength(capabilities.workspaces.length);
  });

  // 【補足】同一オリジン（ローカル）ならアイコンは付かない。
  it('leaves local workspace folders unmarked', () => {
    workspace.baseUrl = window.location.origin;

    renderSidebar();

    expect(
      container.querySelectorAll(
        '[data-testid="remote-workspace-folder-icon"]',
      ),
    ).toHaveLength(0);
  });

  // 【補足】「Add workspace」はサイドバー内で処理せず、App 側のダイアログを開くコールバックへ委譲する。
  it('delegates Add workspace to the App-owned dialog', () => {
    const onOpenAddWorkspace = vi.fn();
    renderSidebar({ onOpenAddWorkspace });

    const addButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add workspace"]',
    );
    expect(addButton).not.toBeNull();
    act(() => click(addButton!));

    expect(onOpenAddWorkspace).toHaveBeenCalledOnce();
  });

  // 【補足】secondary にロックされたとき、primary のピン留め/アーカイブ済みセッションが混ざらず、
  // 一覧取得が secondary のクライアントにだけ、正しいクエリ（sourceType 等）で送られること。
  it('scopes pinned and archived sessions to a locked secondary workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    active.sessions.push({
      sessionId: 'primary-pinned',
      displayName: 'Primary pinned',
      workspaceCwd: '/tmp/project',
    });
    archived.sessions.push({
      sessionId: 'primary-archived',
      displayName: 'Primary archived',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    });
    const listSecondarySessions = vi.fn(
      async (options?: {
        archiveState?: string;
        group?: string;
        sourceType?: string;
        pageSize?: number;
      }) => {
        if (options?.group === 'pinned') {
          return [
            {
              sessionId: 'secondary-pinned',
              displayName: 'Secondary pinned',
            },
          ];
        }
        if (options?.archiveState === 'archived') {
          return [
            {
              sessionId: 'secondary-archived',
              displayName: 'Secondary archived',
              isArchived: true,
            },
          ];
        }
        return [];
      },
    );
    workspace.client.workspaceByCwd.mockImplementation(() => ({
      listWorkspaceSessions: listSecondarySessions,
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession,
    }));

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    const pinnedCallIndex = listSecondarySessions.mock.calls.findIndex(
      ([options]) => options?.group === 'pinned',
    );
    expect(pinnedCallIndex).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await listSecondarySessions.mock.results[pinnedCallIndex]?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Secondary pinned');
    expect(container.textContent).not.toContain('Primary pinned');

    await openArchiveSettings();
    expect(refreshSessionCatalogQueries).toHaveBeenCalledWith([
      expect.objectContaining({
        routeKind: 'qualified',
        workspaceCwd: '/tmp/other',
        options: expect.objectContaining({ archiveState: 'archived' }),
      }),
    ]);
    expect(refreshSessionCatalogQueries).not.toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ routeKind: 'legacy' }),
      ]),
    );
    const archivedCallIndex = listSecondarySessions.mock.calls.findIndex(
      ([options]) => options?.archiveState === 'archived',
    );
    expect(archivedCallIndex).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await listSecondarySessions.mock.results[archivedCallIndex]?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Secondary archived');
    expect(container.textContent).not.toContain('Primary archived');
    expect(
      useSessions.mock.calls.every(([options]) =>
        options?.archiveState === 'archived'
          ? options?.sourceType === undefined
          : options?.sourceType === 'default',
      ),
    ).toBe(true);
    const ordinaryCalls = listSecondarySessions.mock.calls.filter(
      ([options]) => options?.pageSize !== 100,
    );
    expect(ordinaryCalls.length).toBeGreaterThan(0);
    expect(
      ordinaryCalls.every(([options]) =>
        options?.archiveState === 'archived'
          ? options?.sourceType === undefined
          : options?.sourceType === 'default',
      ),
    ).toBe(true);
    const activityCalls = listSecondarySessions.mock.calls.filter(
      ([options]) => options?.pageSize === 100,
    );
    expect(activityCalls.length).toBeGreaterThan(0);
    for (const [options] of activityCalls) {
      expect(options).toEqual({
        pageSize: 100,
        archiveState: 'active',
        view: 'organized',
        group: 'all',
      });
    }
  });

  // 【補足】ロック中の信頼済み secondary の行でも、通常の操作（エクスポート等）がそのワークスペース経由で行えること。
  it('gives a locked trusted secondary active row normal actions through its workspace', async () => {
    const exportResult = {
      content: '<p>secondary export</p>',
      filename: 'secondary.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    connection.sessionId = 'current-secondary';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
      ],
    };
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const primaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const primaryExport = vi.fn().mockResolvedValue(exportResult);
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const secondaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    const makeClient = (
      cwd: string,
      actions: {
        organization: ReturnType<typeof vi.fn>;
        archive: ReturnType<typeof vi.fn>;
        export: ReturnType<typeof vi.fn>;
      },
    ) => ({
      listWorkspaceSessions: async (options?: { archiveState?: string }) =>
        cwd === '/tmp/other' && options?.archiveState === 'active'
          ? [
              {
                sessionId: 'current-secondary',
                workspaceCwd: cwd,
                displayName: 'Current secondary',
              },
              {
                sessionId: 'other-secondary',
                workspaceCwd: cwd,
                displayName: 'Other secondary',
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'secondary-group',
            name: 'Secondary group',
            color: 'blue',
          },
        ],
        colorOptions: ['blue'],
      }),
      archiveSessionsData: actions.archive,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization: actions.organization,
      exportSession: actions.export,
      exportArchivedSession,
    });
    const primaryClient = makeClient('/tmp/project', {
      organization: primaryOrganization,
      archive: primaryArchive,
      export: primaryExport,
    });
    const secondaryClient = makeClient('/tmp/other', {
      organization: secondaryOrganization,
      archive: secondaryArchive,
      export: secondaryExport,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/tmp/other' ? secondaryClient : primaryClient,
    );
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:secondary-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    await ensureWorkspaceExpanded('other');

    expect(inlineSessionAction('Current secondary', 'Pin')).toBeDefined();
    expect(sessionAction('Current secondary')).toBeDefined();
    expect(sessionAction('Other secondary')).toBeDefined();

    await act(async () => {
      click(inlineSessionAction('Current secondary', 'Pin')!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('current-secondary', {
      isPinned: true,
    });
    expect(primaryOrganization).not.toHaveBeenCalled();

    await selectSessionMenuItem('Current secondary', 'Export');
    await act(async () => {
      await secondaryExport.mock.results.at(-1)?.value;
    });
    expect(secondaryExport).toHaveBeenCalledWith('current-secondary', {
      format: 'html',
    });
    expect(primaryExport).not.toHaveBeenCalled();

    await selectSessionMenuItem('Other secondary', 'Archive');
    await act(async () => {
      await secondaryArchive.mock.results.at(-1)?.value;
    });
    expect(secondaryArchive).toHaveBeenCalledWith(['other-secondary']);
    expect(primaryArchive).not.toHaveBeenCalled();
  }, 15000);

  // 【補足】ロック中 secondary の現在セッション/他セッションの両方に Rename が出ること。
  it('shows rename for current and non-current locked-secondary sessions', async () => {
    connection.sessionId = 'locked-current';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'locked-current',
                workspaceCwd: cwd,
                displayName: 'Locked current',
              },
              {
                sessionId: 'locked-other',
                workspaceCwd: cwd,
                displayName: 'Locked other',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['rename', 'delete', 'archive'],
        inlineItems: ['rename', 'delete'],
      },
    });
    await expandWorkspace('other');

    // Current-session delete is allowed while the session is idle (#12619);
    // archive keeps its current-session restriction.
    // 【訳】現在のセッションでもアイドル中なら削除は許可される（#12619）。
    // 一方アーカイブは現在セッションに対する制限を維持する。
    expect(inlineSessionAction('Locked current', 'Delete')?.disabled).toBe(
      false,
    );
    expect(
      (await openSessionMenuItem('Locked current', 'Archive')).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
    expect(inlineSessionAction('Locked other', 'Rename')?.disabled).toBe(false);
    expect(inlineSessionAction('Locked current', 'Rename')?.disabled).toBe(
      false,
    );
  });

  // 【補足】グループ作成の応答待ちの間にロックが解除された場合、作成後のグループ割り当てを
  // 行わないこと（古い文脈のまま別ワークスペースへ書き込む競合状態（race condition）の防止）。
  it('does not assign a created group after its locked workspace unlocks', async () => {
    let resolveCreate!: (group: {
      id: string;
      name: string;
      color: 'blue';
    }) => void;
    const createSessionGroup = vi.fn(
      () =>
        new Promise<{ id: string; name: string; color: 'blue' }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const onError = vi.fn();
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['blue'],
    });
    Object.assign(workspaceActions, {
      updateSessionOrganization: primaryOrganization,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'group-target',
                workspaceCwd: cwd,
                displayName: 'Locked group target',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      }),
      createSessionGroup,
      updateSessionGroup: vi.fn(),
      deleteSessionGroup: vi.fn(),
      updateSessionOrganization: secondaryOrganization,
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      exportSession,
      exportArchivedSession,
    }));
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_qualified_rest_core',
      ],
    };

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onError,
      sessionActions: { items: ['group'] },
    });
    await ensureWorkspaceExpanded('other');
    const groupTrigger = sessionAction('Locked group target');
    expect(groupTrigger).toBeDefined();
    await act(async () => {
      click(groupTrigger!);
      await Promise.resolve();
    });
    const groupItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes('Group'));
    expect(groupItem).toBeDefined();
    await act(async () => {
      click(groupItem!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const createGroup = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]',
      ),
    ).find((button) => button.textContent?.includes('Create group'));
    expect(createGroup).toBeDefined();
    await act(async () => {
      click(createGroup!);
      await Promise.resolve();
    });

    const groupName = document.body.querySelector<HTMLInputElement>(
      '#session-group-name',
    );
    expect(groupName).not.toBeNull();
    const groupForm = groupName!.closest('form')!;
    await act(async () => {
      setInputValue(groupName!, 'Created during unlock');
      groupForm.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(createSessionGroup).toHaveBeenCalledWith({
      name: 'Created during unlock',
      color: 'blue',
    });

    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await Promise.resolve();
      resolveCreate({
        id: 'created-during-unlock',
        name: 'Created during unlock',
        color: 'blue',
      });
      await createSessionGroup.mock.results[0]?.value;
      await Promise.resolve();
    });

    expect(secondaryOrganization).not.toHaveBeenCalled();
    expect(primaryOrganization).not.toHaveBeenCalled();
    expect(
      document.body.querySelector<HTMLInputElement>('#session-group-name'),
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.any(Error),
      'Group created, but failed to move session into it',
    );
    await act(async () => {
      groupForm.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(createSessionGroup).toHaveBeenCalledTimes(1);
  });

  // 【補足】ロック中 secondary の削除/アーカイブ/色/ピン操作が secondary のクライアントにだけ届くこと。
  it('routes locked secondary delete, archive, color, and pinned mutations only to its client', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
      ],
    };
    const primaryDelete = vi.fn().mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [],
    });
    const primaryArchive = vi.fn().mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const primaryOrganization = vi.fn().mockResolvedValue({});
    const secondaryDelete = vi.fn().mockResolvedValue({
      removed: ['locked-delete'],
      notFound: [],
      errors: [],
    });
    const secondaryArchive = vi.fn().mockResolvedValue({
      archived: ['locked-archive'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    const secondaryOrganization = vi.fn().mockResolvedValue({});
    const makeClient = (
      cwd: string,
      actions: {
        delete: ReturnType<typeof vi.fn>;
        archive: ReturnType<typeof vi.fn>;
        organization: ReturnType<typeof vi.fn>;
      },
    ) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation((options?: { group?: string }) =>
          cwd !== '/tmp/other'
            ? []
            : options?.group === 'pinned'
              ? [
                  {
                    sessionId: 'locked-pinned',
                    workspaceCwd: cwd,
                    displayName: 'Locked pinned',
                    isPinned: true,
                  },
                ]
              : [
                  {
                    sessionId: 'locked-delete',
                    workspaceCwd: cwd,
                    displayName: 'Locked delete',
                  },
                  {
                    sessionId: 'locked-archive',
                    workspaceCwd: cwd,
                    displayName: 'Locked archive',
                  },
                  {
                    sessionId: 'locked-color',
                    workspaceCwd: cwd,
                    displayName: 'Locked color',
                  },
                ],
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups:
          cwd === '/tmp/other'
            ? [
                {
                  id: 'secondary-group',
                  name: 'Secondary group',
                  color: 'blue',
                },
              ]
            : [],
        colorOptions: ['blue'],
      }),
      archiveSessionsData: actions.archive,
      unarchiveSessionsData,
      deleteSessionsData: actions.delete,
      updateSessionOrganization: actions.organization,
      exportSession,
      exportArchivedSession,
    });
    const primaryClient = makeClient('/tmp/project', {
      delete: primaryDelete,
      archive: primaryArchive,
      organization: primaryOrganization,
    });
    const secondaryClient = makeClient('/tmp/other', {
      delete: secondaryDelete,
      archive: secondaryArchive,
      organization: secondaryOrganization,
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) =>
      cwd === '/tmp/other' ? secondaryClient : primaryClient,
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['pin', 'group', 'archive', 'delete'],
        inlineItems: ['pin'],
      },
    });
    await expandWorkspace('other');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked delete', 'Delete');
    await act(async () => {
      click(dialogButton('Delete'));
      await secondaryDelete.mock.results.at(-1)?.value;
    });
    expect(secondaryDelete).toHaveBeenCalledWith(['locked-delete']);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked archive', 'Archive');
    await act(async () => {
      await secondaryArchive.mock.results.at(-1)?.value;
    });
    expect(secondaryArchive).toHaveBeenCalledWith(['locked-archive']);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked color', 'Group');
    const blue = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((button) => button.textContent?.includes('Blue'));
    expect(blue).toBeDefined();
    await act(async () => {
      click(blue!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-color', {
      color: 'blue',
      groupId: null,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await selectSessionMenuItem('Locked color', 'Group');
    const namedGroup = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((button) => button.textContent?.includes('Secondary group'));
    expect(namedGroup).toBeDefined();
    await act(async () => {
      click(namedGroup!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-color', {
      groupId: 'secondary-group',
      color: null,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    refreshWorkspaceSessionCatalog.mockClear();

    await act(async () => {
      click(inlineSessionAction('Locked pinned', 'Unpin')!);
      await secondaryOrganization.mock.results.at(-1)?.value;
    });
    expect(secondaryOrganization).toHaveBeenCalledWith('locked-pinned', {
      isPinned: false,
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
    expect(primaryDelete).not.toHaveBeenCalled();
    expect(primaryArchive).not.toHaveBeenCalled();
    expect(primaryOrganization).not.toHaveBeenCalled();
  }, 15000);

  // 【補足】workspace_qualified_rest_core 機能が無いと、ワークスペース修飾付き REST で破壊的操作を
  // 送れないため、ピン/アーカイブ/削除/グループ操作を一切出さず、何も呼ばないこと。
  it('requires workspace_qualified_rest_core for locked secondary destructive and organization controls', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        'multi_workspace_sessions',
        'session_archive',
        'session_organization',
        'workspace_session_export',
      ],
    };
    const secondaryDelete = vi.fn();
    const secondaryOrganization = vi.fn();
    const secondaryArchive = vi.fn();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'without-rest',
                workspaceCwd: cwd,
                displayName: 'Without rest capability',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData: secondaryArchive,
      unarchiveSessionsData,
      deleteSessionsData: secondaryDelete,
      updateSessionOrganization: secondaryOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['pin', 'group', 'archive', 'delete', 'export', 'details'],
        inlineItems: ['pin', 'delete'],
      },
    });
    await expandWorkspace('other');
    await openArchiveSettings();

    expect(refreshSessionCatalogQueries).not.toHaveBeenCalled();

    expect(
      inlineSessionAction('Without rest capability', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Without rest capability', 'Archive'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Without rest capability', 'Delete'),
    ).toBeUndefined();
    const trigger = sessionAction('Without rest capability');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    const items = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).map((item) => item.textContent);
    expect(items).not.toContain('Pin');
    expect(items).not.toContain('Archive');
    expect(items).not.toContain('Session group');
    expect(items).not.toContain('Delete');
    expect(secondaryDelete).not.toHaveBeenCalled();
    expect(secondaryOrganization).not.toHaveBeenCalled();
    expect(secondaryArchive).not.toHaveBeenCalled();
  });

  // 【補足】session_organization が無くても、ロック中ワークスペースの New Task（新規セッション）は使えること。
  it('keeps a trusted locked workspace New Task available without session organization', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'session_organization',
      ),
    };
    const onNewSession = vi.fn(() => true);
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other', onNewSession });
    await expandWorkspace('other');

    expect(
      container.querySelector('button[aria-label="Create session group"]'),
    ).toBeNull();
    const workspaceSection = Array.from(
      container.querySelectorAll<HTMLElement>(`.${workspaceStyles.section}`),
    ).find((section) => section.querySelector('[title="/tmp/other"]'))!;
    const newTask = workspaceSection.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(newTask).not.toBeNull();
    await act(async () => {
      click(newTask!);
      await Promise.resolve();
    });
    expect(onNewSession).toHaveBeenCalledWith('/tmp/other');
  });

  // 【補足】cwd 指定なしの New Task 後は primary ワークスペースのカタログを再取得すること。
  it('refreshes the primary workspace after a cwd-less New Task', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar({ onNewSession });
    const globalNewTask = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(globalNewTask).not.toBeNull();

    await act(async () => {
      click(globalNewTask!);
      await Promise.resolve();
    });

    expect(onNewSession).toHaveBeenCalledWith(undefined);
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/project',
    );
  });

  // 【補足】projectFeaturesEnabled=false（ワークスペース外の文脈）ではランタイム管理（Plugins/Settings 等）を隠し、
  // git ポーリングもしないが、Add workspace など全体操作は残すこと。
  it('hides runtime management but keeps global workspace actions outside workspace contexts', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const workspaceGit = vi.fn().mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      projectFeaturesEnabled: false,
      onOpenAddWorkspace: vi.fn(),
      onOpenWorkspacesOverview: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('button[aria-label="Plugins"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Channels"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Settings"]')).toBeNull();
    expect(
      container.querySelector('button[aria-label="Add workspace"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).not.toBeNull();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  // 【補足】プロジェクト機能を隠しても、ワークスペース行の New Task からワークスペースへ戻れること。
  it('keeps workspace navigation reachable outside workspace contexts', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const onNewSession = vi.fn(() => true);
    renderSidebar({ projectFeaturesEnabled: false, onNewSession });

    expect(workspaceActions.listSessionGroups).toHaveBeenCalled();

    // The row's own New task is the way back into a workspace, so it must
    // survive a context that hides every project-only control.
    // 【訳】行自身の New task がワークスペースへ戻る手段なので、プロジェクト専用の
    // コントロールをすべて隠す文脈でも残っていなければならない。
    const rowNewTask = workspaceAction(
      '/tmp/project',
    )?.parentElement?.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(rowNewTask).toBeDefined();
    await act(async () => {
      click(rowNewTask!);
      await Promise.resolve();
    });

    expect(onNewSession).toHaveBeenLastCalledWith('/tmp/project');
  });

  // 【補足】Channels タブ表示中にプロジェクト機能が隠れても、チャネル取得（useChannels）は有効のままであること。
  it('keeps channel grouping when project features hide while the channel source is active', async () => {
    enableChannelOrganization();
    renderSidebar();
    await switchSessionSource('Channels');
    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
    });

    renderSidebar({ projectFeaturesEnabled: false });

    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
    });
  });

  // 【補足】プロジェクト機能が隠れている間は、プロジェクトの検索状態をクリアすること。
  it('clears project search state while project features are hidden', async () => {
    active.sessions = [
      {
        sessionId: 'visible-session',
        displayName: 'Visible session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'missing');
      await Promise.resolve();
    });

    renderSidebar({ projectFeaturesEnabled: false });
    renderSidebar({ projectFeaturesEnabled: true });
    await act(async () => Promise.resolve());

    expect(
      document.querySelector(
        '[role="dialog"] input[aria-label="Search sessions"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain('Visible session');
  });

  // 【補足】ワークスペースメニューからのグループ作成が、そのワークスペース（ロック有無とも）で行われること。
  it.each([
    { cwd: '/tmp/project', locked: false },
    { cwd: '/tmp/other', locked: false },
    { cwd: '/tmp/other', locked: true },
  ])(
    'creates a group through the workspace menu in $cwd (locked: $locked)',
    async ({ cwd, locked }) => {
      connection.capabilities = {
        ...capabilities,
        features: [...capabilities.features, 'session_organization'],
      };
      const group = { id: 'created-group', name: 'My group', color: 'blue' };
      const createSecondaryGroup = vi.fn().mockResolvedValue(group);
      workspaceActions.listSessionGroups.mockResolvedValue({
        groups: [],
        colorOptions: ['blue'],
      });
      workspaceActions.createSessionGroup.mockResolvedValue(group);
      const defaultWorkspaceByCwd =
        workspace.client.workspaceByCwd.getMockImplementation()!;
      workspace.client.workspaceByCwd.mockImplementation(
        (workspaceCwd: string) => ({
          ...defaultWorkspaceByCwd(),
          listSessionGroups: vi
            .fn()
            .mockResolvedValue({ groups: [], colorOptions: ['blue'] }),
          ...(workspaceCwd === '/tmp/other'
            ? { createSessionGroup: createSecondaryGroup }
            : {}),
        }),
      );
      const onNewSession = vi.fn(() => true);
      renderSidebar({
        lockedWorkspaceCwd: locked ? cwd : undefined,
        onNewSession,
      });
      await ensureWorkspaceExpanded(cwd.split('/').at(-1)!);

      expect(
        container.querySelector('button[aria-label="Create group"]'),
      ).toBeNull();
      const trigger = workspaceAction(cwd);
      expect(trigger).toBeDefined();
      const newSession =
        trigger!.parentElement!.querySelector<HTMLButtonElement>(
          'button[aria-label="New session"]',
        );
      expect(newSession).not.toBeNull();
      await act(async () => click(newSession!));
      expect(onNewSession).toHaveBeenCalledWith(cwd);

      await act(async () => click(trigger!));
      expect(menuItemLabels()).toContain('Create group');
      if (locked) expect(menuItemLabels()).toEqual(['Create group']);
      const createGroupItem = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent === 'Create group');
      await act(async () => {
        click(createGroupItem!);
        await Promise.resolve();
      });
      expect(document.body.querySelector('[role="menu"]')).toBeNull();
      const groupName = document.body.querySelector<HTMLInputElement>(
        '#session-group-name',
      );
      expect(groupName).not.toBeNull();
      await act(async () => setInputValue(groupName!, 'My group'));
      await act(async () => {
        groupName!.form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await Promise.resolve();
      });
      const expectedClient =
        cwd === '/tmp/project'
          ? workspaceActions.createSessionGroup
          : createSecondaryGroup;
      const otherClient =
        cwd === '/tmp/project'
          ? createSecondaryGroup
          : workspaceActions.createSessionGroup;
      expect(expectedClient).toHaveBeenCalledExactlyOnceWith({
        name: 'My group',
        color: 'blue',
      });
      expect(otherClient).not.toHaveBeenCalled();
      expect(document.body.querySelector('#session-group-name')).toBeNull();
    },
  );

  // 【補足】機能フラグ無し・items に 'group' 無し等、グループ作成が使えない条件ではメニューに出ないこと。
  it.each([
    { cwd: '/tmp/other', enabled: false, items: ['group'] as const },
    { cwd: '/tmp/other', enabled: true, items: [] as const },
    { cwd: '/tmp/danger', enabled: true, items: ['group'] as const },
  ])(
    'omits group creation when unavailable ($cwd, enabled: $enabled, items: $items)',
    async ({ cwd, enabled, items }) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          ...(enabled ? ['session_organization'] : []),
        ],
      };
      renderSidebar({ sessionActions: { items: [...items] } });
      await act(async () => click(workspaceAction(cwd)!));
      expect(menuItemLabels()).not.toContain('Create group');
    },
  );

  // 【補足】items / inlineItems 設定が、ロック中の通常行・ピン留め行・アーカイブ行で一貫して効くこと。
  it('applies items and inlineItems consistently to locked normal, pinned, and archived rows', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
        'workspace_archived_session_export',
      ],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { group?: string; archiveState?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'configured-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Configured pinned',
                  isPinned: true,
                },
              ];
            }
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'configured-archived',
                  workspaceCwd: cwd,
                  displayName: 'Configured archived',
                  isArchived: true,
                },
              ];
            }
            return [
              {
                sessionId: 'configured-normal',
                workspaceCwd: cwd,
                displayName: 'Configured normal',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: {
        items: ['details', 'pin', 'group', 'archive', 'export', 'delete'],
        inlineItems: ['pin'],
      },
    });
    await expandWorkspace('other');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    await act(async () => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toEqual(['Create group']);
    await act(async () => {
      document.body
        .querySelector('[role="menu"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    expect(inlineSessionAction('Configured normal', 'Pin')).toBeDefined();
    expect(inlineSessionAction('Configured normal', 'Archive')).toBeUndefined();
    const normalItems = await openSessionMenuItems('Configured normal');
    expect(normalItems).toEqual(
      expect.arrayContaining([
        'Archive',
        'Group',
        'Export conversation record',
        'Delete',
      ]),
    );
    expect(normalItems).not.toContain('Details');

    expect(inlineSessionAction('Configured pinned', 'Unpin')).toBeDefined();
    expect(inlineSessionAction('Configured pinned', 'Archive')).toBeUndefined();

    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const archivedItems = await openSessionMenuItems('Configured archived');
    expect(archivedItems).toEqual(['Delete']);
    expect(
      inlineSessionAction('Configured archived', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Configured archived', 'Restore')).toBeDefined();
    expect(archivedItems).not.toContain('Pin');
    expect(archivedItems).not.toContain('Group');
    expect(archivedItems).not.toContain('Details');
  });

  // 【補足】items が空なら、ロック中のどの行にも操作ボタンが出ないこと。
  it('renders locked normal, pinned, and archived rows action-free when no items are configured', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_session_export',
        'workspace_archived_session_export',
      ],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { group?: string; archiveState?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'empty-actions-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Empty actions pinned',
                  isPinned: true,
                },
              ];
            }
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'empty-actions-archived',
                  workspaceCwd: cwd,
                  displayName: 'Empty actions archived',
                  isArchived: true,
                },
              ];
            }
            return [
              {
                sessionId: 'empty-actions-normal',
                workspaceCwd: cwd,
                displayName: 'Empty actions normal',
                groupId: 'empty-actions-group',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'empty-actions-group',
            name: 'Empty actions group',
            color: 'blue',
          },
        ],
      }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { items: [] },
    });
    await expandWorkspace('other');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    for (const label of ['Empty actions normal', 'Empty actions pinned']) {
      expect(sessionAction(label)).toBeUndefined();
      expect(inlineSessionAction(label, 'Pin')).toBeUndefined();
      expect(archiveButtonFor(label)).toBeUndefined();
    }
    expect(container.textContent).toContain('Empty actions group');
    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();

    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionAction('Empty actions archived')).toBeUndefined();
    expect(
      inlineSessionAction(
        'Empty actions archived',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Empty actions archived', 'Restore'),
    ).toBeUndefined();
    expect(archiveSessionsData).not.toHaveBeenCalled();
    expect(unarchiveSessionsData).not.toHaveBeenCalled();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();
    expect(exportSession).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  // 【補足】primary のグループ見出しの操作は、現在の（ライブな）organization ポリシーに従って出し分けること。
  it('gates primary group header controls on the live organization policy', async () => {
    const organizedCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizedCapabilities;
    workspace.capabilities = organizedCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [
        {
          id: 'primary-policy-group',
          name: 'Primary policy group',
          color: 'blue',
        },
      ],
      colorOptions: ['blue'],
    });

    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Primary policy group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).not.toBeNull();

    renderSidebar({ sessionActions: { items: [] } });
    expect(container.textContent).toContain('Primary policy group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();

    connection.capabilities = {
      ...organizedCapabilities,
      features: organizedCapabilities.features.filter(
        (feature) => feature !== 'session_organization',
      ),
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar({ sessionActions: { items: ['group'] } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).toBeNull();
  });

  // 【補足】同じ sessionId が別ワークスペースにあっても、エクスポートや「現在」判定は cwd で区別されること。
  it('keeps equal-id active export and current state isolated by workspace cwd', async () => {
    const exportResult = {
      content: '<p>export</p>',
      filename: 'shared.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    let resolveSecondaryExport:
      | ((value: typeof exportResult) => void)
      | undefined;
    const secondaryExport = vi.fn(
      () =>
        new Promise<typeof exportResult>((resolve) => {
          resolveSecondaryExport = resolve;
        }),
    );
    connection.sessionId = 'shared-active';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_export',
        'workspace_session_export',
      ],
    };
    active.sessions.push({
      sessionId: 'shared-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary shared active',
    });
    active.exportSession.mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: async () =>
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'shared-active',
                workspaceCwd: cwd,
                displayName: 'Secondary shared active',
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession: secondaryExport,
      exportArchivedSession,
    }));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:shared'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await Promise.resolve();
    });
    await ensureWorkspaceExpanded('other');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Secondary shared active');
    await selectSessionMenuItem(
      'Secondary shared active',
      'Export conversation record',
    );
    expect(secondaryExport).toHaveBeenCalledOnce();

    connection.workspaceCwd = '/tmp/project';
    renderSidebar();
    const primaryRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('Primary shared active'));
    expect(primaryRow?.getAttribute('aria-current')).toBe('page');
    await selectSessionMenuItem(
      'Primary shared active',
      'Export conversation record',
    );
    await act(async () => {
      await active.exportSession.mock.results.at(-1)?.value;
      resolveSecondaryExport?.(exportResult);
      await Promise.resolve();
    });
    expect(active.exportSession).toHaveBeenCalledWith('shared-active', 'html');
  });

  // 【補足】session_export 機能だけの場合、primary のエクスポートは primary の経路で行うこと。
  it('keeps primary active export on the primary action under session_export only', async () => {
    const exportResult = {
      content: '<p>primary export</p>',
      filename: 'primary.html',
      mimeType: 'text/html',
      format: 'html' as const,
    };
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_export'],
    };
    active.sessions.push({
      sessionId: 'primary-export',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary export',
    });
    active.exportSession.mockResolvedValue(exportResult);
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((_cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession: secondaryExport,
      exportArchivedSession,
    }));
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:primary-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderSidebar();
    await selectSessionMenuItem('Primary export', 'Export');
    await act(async () => {
      await active.exportSession.mock.results.at(-1)?.value;
    });

    expect(active.exportSession).toHaveBeenCalledWith('primary-export', 'html');
    expect(secondaryExport).not.toHaveBeenCalled();
  });

  // 【補足】session_export だけから secondary のエクスポート可否を推測しない（出さない）こと。
  it('does not infer secondary active export from session_export', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_export'],
    };
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'secondary-legacy-export',
                workspaceCwd: cwd,
                displayName: 'Secondary legacy export',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await expandWorkspace('other');

    expect(
      inlineSessionAction('Secondary legacy export', 'Export'),
    ).toBeUndefined();
    const trigger = sessionAction('Secondary legacy export');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.includes('Export')),
    ).toBe(false);
  });

  // 【補足】アーカイブ行の操作は、古い cwd へフォールバックせず、設定済み・信頼済みの場合のみ出すこと。
  it('applies configured, trusted archived actions without a stale-cwd fallback', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push(
      {
        sessionId: 'primary-archived-controlled',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary archived controlled',
        isArchived: true,
      },
      {
        sessionId: 'stale-archived-controlled',
        workspaceCwd: '/tmp/stale',
        displayName: 'Stale archived controlled',
        isArchived: true,
      },
    );

    renderSidebar({
      sessionActions: {
        items: ['details', 'archive', 'delete', 'export'],
      },
    });
    await openArchiveSettings();

    await act(async () => {
      click(inlineSessionAction('Primary archived controlled', 'Restore')!);
      await archived.unarchiveSession.mock.results.at(-1)?.value;
    });
    expect(archived.unarchiveSession).toHaveBeenCalledWith(
      'primary-archived-controlled',
    );

    expect(sessionAction('Stale archived controlled')).toBeUndefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  // 【補足】削除確認中にそのワークスペースが消えたら、削除候補（確認ダイアログ）をクリアすること。
  it('clears a secondary delete candidate after its workspace disappears', async () => {
    const primaryDelete = active.deleteSession;
    const secondaryDelete = vi.fn().mockResolvedValue({
      removed: ['secondary-delete'],
      notFound: [],
      errors: [],
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue(
        cwd === '/tmp/other'
          ? [
              {
                sessionId: 'secondary-delete',
                workspaceCwd: cwd,
                displayName: 'Secondary delete',
              },
            ]
          : [],
      ),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData:
        cwd === '/tmp/other' ? secondaryDelete : deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary delete', 'Delete');
    expect(document.body.textContent).toContain('Delete Session');

    const catalogWithoutSecondary = {
      ...capabilities,
      workspaces: capabilities.workspaces.filter(
        (entry) => entry.cwd !== '/tmp/other',
      ),
    };
    connection.capabilities = catalogWithoutSecondary;
    workspace.capabilities = catalogWithoutSecondary;
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('Delete Session');
    expect(secondaryDelete).not.toHaveBeenCalled();
    expect(primaryDelete).not.toHaveBeenCalled();
  });

  // 【補足】capabilities に workspaces 一覧が無い旧デーモンでは、従来の primary 操作を維持すること。
  it('keeps legacy primary actions when capabilities omit the workspace catalog', async () => {
    const legacyCapabilities = {
      qwenCodeVersion: '1.2.3',
      workspaceCwd: '/tmp/project',
      features: ['session_archive', 'session_export', 'session_organization'],
    };
    connection.capabilities = legacyCapabilities;
    workspace.capabilities = legacyCapabilities;
    active.sessions.push({
      sessionId: 'legacy-primary',
      workspaceCwd: '/tmp/project',
      displayName: 'Legacy primary',
    });

    renderSidebar({
      // App normalizes an omitted capabilities.workspaces field to [].
      // 【訳】App は capabilities.workspaces が省略された場合を [] に正規化する。
      workspaces: [],
      sessionActions: {
        items: [
          'rename',
          'details',
          'pin',
          'group',
          'archive',
          'export',
          'delete',
        ],
        inlineItems: ['rename', 'pin', 'export', 'delete'],
      },
    });
    await expandWorkspace('project');

    expect(inlineSessionAction('Legacy primary', 'Rename')).toBeUndefined();
    expect(inlineSessionAction('Legacy primary', 'Pin')).toBeDefined();
    expect(
      (await openSessionMenuItem('Legacy primary', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);
    expect(
      inlineSessionAction('Legacy primary', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Legacy primary', 'Delete')?.disabled).toBe(
      false,
    );
    expect(sessionAction('Legacy primary')).toBeDefined();
    expect(
      inlineSessionAction('Legacy primary', 'Pin')
        ?.closest<HTMLElement>('[class*="sessionMetaSlot"]')
        ?.style.getPropertyValue('--session-actions-width'),
    ).toBe('104px');
  });

  // 【補足】明示された primary の cwd がカタログから消えたら、操作を出さない（安全側に倒す fail closed）こと。
  it('fails closed for an explicit primary cwd that disappears from the catalog', async () => {
    const primaryOnlyCatalog = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
      ],
      workspaces: capabilities.workspaces.filter((entry) => entry.primary),
    };
    connection.capabilities = primaryOnlyCatalog;
    workspace.capabilities = primaryOnlyCatalog;
    active.sessions.push(
      {
        sessionId: 'explicit-primary-stale',
        workspaceCwd: '/tmp/project',
        displayName: 'Explicit primary stale',
      },
      {
        sessionId: 'implicit-primary-fallback',
        displayName: 'Implicit primary fallback',
      },
    );

    const mutationActions = {
      items: ['rename', 'pin', 'group', 'archive', 'export', 'delete'] as const,
      inlineItems: ['rename', 'pin', 'export', 'delete'] as const,
    };
    renderSidebar({ sessionActions: mutationActions });
    await expandWorkspace('project');
    await act(async () => {
      click(inlineSessionAction('Explicit primary stale', 'Delete')!);
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Delete Session');

    const catalogWithoutPrimary = {
      ...primaryOnlyCatalog,
      workspaces: [],
    };
    connection.capabilities = catalogWithoutPrimary;
    workspace.capabilities = catalogWithoutPrimary;
    renderSidebar({ sessionActions: mutationActions });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.textContent).not.toContain('Delete Session');
    expect(sessionAction('Explicit primary stale')).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Delete'),
    ).toBeUndefined();
    expect(archiveButtonFor('Explicit primary stale')).toBeUndefined();
    expect(
      inlineSessionAction('Explicit primary stale', 'Export'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Implicit primary fallback', 'Delete'),
    ).toBeDefined();
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.archiveSession).not.toHaveBeenCalled();
    expect(active.exportSession).not.toHaveBeenCalled();
  });

  // 【補足】cwd を持たない primary 行は、接続側の cwd も省略されていれば「現在セッション」とみなすこと。
  it('treats a no-cwd primary row as current when the connection cwd is omitted', async () => {
    connection.sessionId = 'current-no-cwd';
    connection.workspaceCwd = '';
    active.sessions.push({
      sessionId: 'current-no-cwd',
      displayName: 'Current no-cwd primary',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'current-no-cwd',
              workspaceCwd: cwd,
              displayName: 'Equal-id secondary',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: {
        items: ['rename', 'archive', 'delete'],
        inlineItems: ['rename', 'delete'],
      },
    });
    await expandWorkspace('project');
    await expandWorkspace('other');

    const rename = inlineSessionAction('Current no-cwd primary', 'Rename');
    const remove = inlineSessionAction('Current no-cwd primary', 'Delete');
    expect(rename?.disabled).toBe(false);
    // Current-session delete is allowed while the session is idle (#12619).
    // 【訳】現在のセッションでもアイドル中なら削除は許可される（#12619）。
    expect(remove?.disabled).toBe(false);
    const archive = await openSessionMenuItem(
      'Current no-cwd primary',
      'Archive',
    );
    expect(archive.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      click(archive);
      await Promise.resolve();
    });
    expect(
      (await openSessionMenuItem('Equal-id secondary', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);

    expect(active.archiveSession).not.toHaveBeenCalled();

    // Delete is the inverse of archive for the current row: enabled while
    // idle, and clicking it opens the confirmation dialog (#12619).
    // 【訳】現在行に対して削除はアーカイブの逆の扱い: アイドル中は有効で、
    // クリックすると確認ダイアログが開く（#12619）。
    await act(async () => {
      click(remove!);
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('Delete Session');
    // Opening the confirmation must not delete anything by itself.
    // 【訳】確認ダイアログを開いただけで何かが削除されてはならない。
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  // 【補足】cwd 無しの primary の rename が重複実行されず、完了後に処理中（busy）状態が解除されること。
  it('deduplicates pending no-cwd primary renames and clears the busy identity afterward', async () => {
    let resolveFirstRename!: () => void;
    connection.sessionId = 'rename-no-cwd';
    connection.workspaceCwd = '';
    active.sessions.push({
      sessionId: 'rename-no-cwd',
      displayName: 'Rename no-cwd primary',
    });
    sessionActions.renameSession
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstRename = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    expect(
      inlineSessionAction('Rename no-cwd primary', 'Rename')?.disabled,
    ).toBe(false);
    await act(async () => {
      click(inlineSessionAction('Rename no-cwd primary', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    const form = input!.closest('form')!;
    await act(async () => {
      setInputValue(input!, 'First rename');
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstRename();
      await sessionActions.renameSession.mock.results[0]?.value;
      await Promise.resolve();
    });

    await act(async () => {
      click(inlineSessionAction('Rename no-cwd primary', 'Rename')!);
      await Promise.resolve();
    });
    const secondInput = container.querySelector<HTMLInputElement>('input');
    expect(secondInput).not.toBeNull();
    await act(async () => {
      setInputValue(secondInput!, 'Second rename');
      secondInput!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await sessionActions.renameSession.mock.results[1]?.value;
    });
    expect(sessionActions.renameSession).toHaveBeenCalledTimes(2);
  });

  // 【補足】現在でないセッションの rename は、そのワークスペースの経路（updateSessionMetadata）で行うこと。
  it('renames a non-current session through its workspace route', async () => {
    const onLoadSession = vi.fn();
    connection.sessionId = 'current-session';
    active.sessions.push(
      {
        sessionId: 'current-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'other-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Other session',
      },
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
      onLoadSession,
    });
    await expandWorkspace('project');

    const rename = inlineSessionAction('Other session', 'Rename');
    expect(rename?.disabled).toBe(false);
    await act(async () => {
      click(rename!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'Renamed other session');
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      input!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await updateSessionMetadata.mock.results.at(-1)?.value;
    });

    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/project',
    );
    expect(updateSessionMetadata).toHaveBeenCalledWith('other-session', {
      displayName: 'Renamed other session',
    });
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/project',
    );
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
    expect(onLoadSession).not.toHaveBeenCalled();
  });

  // 【補足】表示中の行を rename しても、プレビュー（先頭 5 件表示）が展開されないこと。
  it('does not expand the session preview while renaming a visible row', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push(
      ...Array.from({ length: 7 }, (_, index) => ({
        sessionId: `preview-session-${index + 1}`,
        workspaceCwd: '/tmp/project',
        displayName: `Preview session ${index + 1}`,
      })),
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    expect(sessionRows()).toHaveLength(5);

    await act(async () => {
      click(inlineSessionAction('Preview session 1', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // The edited row stays mounted inside the five-row preview; renaming it
    // must not pull the other two sessions into the DOM.
    // 【訳】編集中の行は 5 行プレビュー内にマウントされたままで、rename によって
    // 他の 2 セッションまで DOM に引き込まれてはならない。
    expect(sessionRows()).toHaveLength(5);
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      ),
    ).toBe(true);
    expect(container.textContent).not.toContain('Preview session 6');
  });

  // 【補足】編集途中にグループカタログが届いて表示構造が変わっても、入力中の下書きが失われないこと。
  it('keeps a typed draft when the group catalog arrives mid-edit', async () => {
    const organizationCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizationCapabilities;
    workspace.capabilities = organizationCapabilities;
    connection.sessionId = 'current-session';
    active.sessions.push(
      ...Array.from({ length: 6 }, (_, index) => ({
        sessionId: `draft-session-${index + 1}`,
        workspaceCwd: '/tmp/project',
        displayName: `Draft session ${index + 1}`,
        isPinned: false,
      })),
    );
    let resolveGroups!: (value: unknown) => void;
    workspaceActions.listSessionGroups.mockReturnValue(
      new Promise((resolve) => {
        resolveGroups = resolve;
      }),
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    await act(async () => {
      click(inlineSessionAction('Draft session 5', 'Rename')!);
      await Promise.resolve();
    });
    const inputBefore = container.querySelector<HTMLInputElement>('input');
    expect(inputBefore).not.toBeNull();
    await act(async () => {
      setInputValue(inputBefore!, 'My unsaved draft');
      await Promise.resolve();
    });
    expect(
      container.querySelector('[class*="sessionGroupSection"]'),
    ).toBeNull();

    // The first non-empty group catalog switches the flat list to grouped
    // sections, which remounts the edited row.
    // 【訳】最初の空でないグループカタログが届くと、フラット一覧がグループ別セクションに
    // 切り替わり、編集中の行が再マウント（remount）される。
    await act(async () => {
      resolveGroups({
        groups: [{ id: 'group-1', name: 'Group 1', color: 'blue' }],
        colorOptions: ['blue'],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelector('[class*="sessionGroupSection"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Group 1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Ungrouped"]'),
    ).not.toBeNull();
    const inputAfter = container.querySelector<HTMLInputElement>('input');
    // The structure switch remounts the row; the draft must come from the
    // parent's store rather than the new editor's initial state.
    // 【訳】構造の切り替えで行が再マウントされるので、下書きは新しいエディタの初期状態ではなく
    // 親のストアから復元されなければならない。
    expect(inputAfter?.closest('section')?.getAttribute('aria-label')).toBe(
      'Ungrouped',
    );
    expect(inputAfter).not.toBe(inputBefore);
    expect(inputAfter?.value).toBe('My unsaved draft');
  });

  // 【補足】チャネル一覧の並び替えが起きても、ピン留めチャネル行の rename 下書きが保たれること。
  it('keeps a pinned channel rename draft when the channel list reorders', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    let channelSessions: DaemonSessionSummary[] = Array.from(
      { length: 6 },
      (_, index) => ({
        sessionId: `channel-pinned-${index + 1}`,
        displayName: `Channel pinned ${index + 1}`,
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
        isPinned: true,
      }),
    );
    useSessions.mockImplementation(
      (options?: {
        archiveState?: string;
        sourceType?: string;
        group?: string;
      }) => {
        if (options?.archiveState === 'archived') return archived;
        if (options?.sourceType === 'channel' || options?.group === 'pinned') {
          return { ...active, sessions: channelSessions };
        }
        return { ...active, sessions: [] };
      },
    );
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await switchSessionSource('Channels');

    await act(async () => {
      click(inlineSessionAction('Channel pinned 5', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'My channel draft');
      await Promise.resolve();
    });

    // Another session's activity moves ahead of the edited pinned row. The
    // Pinned section is not rendered in Channels, so a refresh must reveal
    // the row in the channel section instead of truncating it.
    // 【訳】別セッションの活動により、編集中のピン留め行より前に並び替わる。Channels では
    // Pinned セクションを描画しないので、再読み込み後は切り捨てず、チャネルセクション内に行を表示すべき。
    channelSessions = [
      channelSessions[5]!,
      channelSessions[0]!,
      channelSessions[1]!,
      channelSessions[2]!,
      channelSessions[3]!,
      channelSessions[4]!,
    ];
    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe(
      'My channel draft',
    );
  });

  // 【補足】先の rename が遅れて完了しても、次に開いた rename エディタが閉じられないこと。
  it('keeps the next rename editor when an earlier rename settles late', async () => {
    connection.sessionId = 'current-session';
    active.sessions.push(
      {
        sessionId: 'current-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'first-session',
        workspaceCwd: '/tmp/project',
        displayName: 'First session',
      },
      {
        sessionId: 'second-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Second session',
      },
    );
    let resolveFirstRename!: (value: unknown) => void;
    updateSessionMetadata
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRename = resolve;
          }),
      )
      .mockResolvedValue({});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    await act(async () => {
      click(inlineSessionAction('First session', 'Rename')!);
      await Promise.resolve();
    });
    const firstInput = container.querySelector<HTMLInputElement>('input');
    expect(firstInput).not.toBeNull();
    await act(async () => {
      setInputValue(firstInput!, 'First renamed');
      firstInput!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });
    expect(updateSessionMetadata).toHaveBeenCalledTimes(1);

    await act(async () => {
      click(inlineSessionAction('Second session', 'Rename')!);
      await Promise.resolve();
    });
    const secondInput = container.querySelector<HTMLInputElement>('input');
    expect(secondInput).not.toBeNull();
    await act(async () => {
      setInputValue(secondInput!, 'Second renamed');
      await Promise.resolve();
    });

    await act(async () => {
      resolveFirstRename({ displayName: 'First renamed' });
      await updateSessionMetadata.mock.results[0]?.value;
      await Promise.resolve();
    });

    const survivor = container.querySelector<HTMLInputElement>('input');
    expect(survivor).not.toBeNull();
    expect(survivor!.value).toBe('Second renamed');
  });

  // 【補足】保存中のセッションに対して rename エディタを再度開かないこと。
  it('does not reopen a rename editor while that session is saving', async () => {
    active.sessions.push({
      sessionId: 'other-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Other session',
    });
    let resolveRename!: (value: unknown) => void;
    updateSessionMetadata.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRename = resolve;
        }),
    );

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');
    await act(async () => {
      click(inlineSessionAction('Other session', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    act(() => {
      input!
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });

    act(() => click(inlineSessionAction('Other session', 'Rename')!));
    expect(container.querySelector<HTMLInputElement>('input')).toBeNull();

    await act(async () => {
      resolveRename({ displayName: 'Other session' });
      await updateSessionMetadata.mock.results[0]?.value;
      await Promise.resolve();
    });
    act(() => click(inlineSessionAction('Other session', 'Rename')!));
    expect(container.querySelector<HTMLInputElement>('input')).not.toBeNull();
  });

  // 【補足】ユーザーが閉じたワークスペースの折りたたみ状態は、セクションが再マウントされても維持されること。
  it('keeps a persisted workspace collapse when sections remount', async () => {
    connection.workspaceCwd = '/tmp/other';
    connection.sessionId = 'secondary-session';

    renderSidebar();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // The current session lives in the secondary workspace, so it was
    // auto-expanded once.
    // 【訳】現在のセッションは secondary ワークスペースにあるので、一度だけ自動展開された。
    const secondaryHeader = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find((button) => button.textContent?.includes('other'));
    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('true');

    // The user collapses it; the choice is persisted.
    // 【訳】ユーザーが折りたたむと、その選択が（localStorage に）保存される。
    await act(async () => {
      click(secondaryHeader()!);
      await Promise.resolve();
    });
    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('false');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.workspace-expanded:secondary',
      ),
    ).toBe('false');

    // Toggle the Projects header off/on: every workspace section remounts,
    // replaying the stale one-shot auto-expand.
    // 【訳】Projects 見出しを閉じて開き直すと全ワークスペースセクションが再マウントされ、
    // 古い一回限りの自動展開が再実行されてしまう（それでも閉じたままであることを確認）。
    const projectsToggle = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
      ).find(
        (button) =>
          button.textContent?.includes('Workspaces') &&
          !button.textContent?.includes('other'),
      );
    expect(projectsToggle()).toBeDefined();
    await act(async () => {
      click(projectsToggle()!);
      await Promise.resolve();
    });
    await act(async () => {
      click(projectsToggle()!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(secondaryHeader()?.getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】workspace_session_metadata 非対応なら、現在でないセッションの rename を出さないこと。
  it('hides non-current rename when workspace metadata is unsupported', async () => {
    connection.sessionId = 'current-session';
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'workspace_session_metadata',
      ),
    };
    active.sessions.push(
      {
        sessionId: 'current-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Current session',
      },
      {
        sessionId: 'other-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Other session',
      },
    );

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await expandWorkspace('project');

    expect(inlineSessionAction('Current session', 'Rename')).toBeDefined();
    expect(inlineSessionAction('Other session', 'Rename')).toBeUndefined();
  });

  // 【補足】items に rename が無ければ、ダブルクリックでも編集に入らないこと。
  it('honors a missing rename item for double-click editing', async () => {
    connection.sessionId = 'current-primary';
    active.sessions.push({
      sessionId: 'current-primary',
      workspaceCwd: '/tmp/project',
      displayName: 'Current primary',
    });
    renderSidebar({ sessionActions: { items: ['details'] } });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Current primary'));
    expect(row).toBeDefined();
    await act(async () => {
      row?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelector('input')).toBeNull();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
  });

  // 【補足】信頼済み secondary のワークスペースメニューに通常の操作が並ぶこと。
  it('shows trusted secondary workspace actions', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.group === 'pinned'
        ? [
            {
              sessionId: 'pinned-secondary',
              workspaceCwd: cwd,
              displayName: 'Pinned secondary',
              isPinned: true,
            },
          ]
        : [],
    );

    renderSidebar({ sessionActions: { inlineItems: ['pin'] } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(inlineSessionAction('Pinned secondary', 'Delete')).toBeUndefined();
    expect(inlineSessionAction('Pinned secondary', 'Rename')).toBeUndefined();
    const items = await openSessionMenuItems('Pinned secondary');
    expect(items).toEqual(expect.arrayContaining(['Rename', 'Delete']));

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(sessionAction('Pinned secondary')).toBeDefined();
  });

  // 【補足】ロックされていない信頼済み secondary のセッション操作が使えること。
  it('allows trusted unlocked secondary session actions', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'workspace_archived_session_export',
      ],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: ['blue'],
    });
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: vi
        .fn()
        .mockImplementation(
          (options?: { archiveState?: string; group?: string }) => {
            if (cwd !== '/tmp/other') return [];
            if (options?.archiveState === 'archived') {
              return [
                {
                  sessionId: 'unlocked-archived',
                  workspaceCwd: cwd,
                  displayName: 'Unlocked archived',
                  isArchived: true,
                },
              ];
            }
            if (options?.group === 'pinned') {
              return [
                {
                  sessionId: 'unlocked-pinned',
                  workspaceCwd: cwd,
                  displayName: 'Unlocked pinned',
                  isPinned: true,
                },
              ];
            }
            return [
              {
                sessionId: 'unlocked-normal',
                workspaceCwd: cwd,
                displayName: 'Unlocked normal',
                groupId: 'restricted-group',
              },
            ];
          },
        ),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [
          {
            id: 'restricted-group',
            name: 'Restricted group',
            color: 'blue',
          },
        ],
        colorOptions: ['blue'],
      }),
      archiveSessionsData,
      unarchiveSessionsData,
      deleteSessionsData,
      updateSessionOrganization,
      exportSession,
      exportArchivedSession,
    }));

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await expandWorkspace('other');
    await openArchiveSettings();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(inlineSessionAction('Unlocked normal', 'Pin')).toBeDefined();
    expect(inlineSessionAction('Unlocked normal', 'Delete')).toBeUndefined();
    const activeItems = await openSessionMenuItems('Unlocked normal');
    expect(activeItems).toEqual(expect.arrayContaining(['Rename', 'Delete']));

    expect(activeItems).toContain('Archive');
    expect(inlineSessionAction('Unlocked pinned', 'Unpin')).toBeDefined();
    expect(await openSessionMenuItems('Unlocked pinned')).toContain('Archive');

    const archivedItems = await openSessionMenuItems('Unlocked archived');
    expect(archivedItems).toEqual(['Rename', 'Delete']);
    expect(
      inlineSessionAction('Unlocked archived', 'Export conversation record'),
    ).toBeDefined();
    expect(inlineSessionAction('Unlocked archived', 'Restore')).toBeDefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();

    expect(container.textContent).toContain('Restricted group');
    expect(
      container.querySelector('button[aria-label="Create group"]'),
    ).toBeNull();
    await act(async () => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Create group');
    expect(
      container.querySelector('button[aria-label="Rename group"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Delete group"]'),
    ).not.toBeNull();
  });

  // 【補足】別ワークスペースに同じ sessionId があっても、rename 編集状態が持ち越されないこと。
  it('does not carry an active rename edit across equal session ids in another workspace', async () => {
    connection.sessionId = 'shared-session';
    connection.workspaceCwd = '/tmp/other';
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    active.sessions.push({
      sessionId: 'shared-session',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary shared',
      isPinned: true,
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.group === 'pinned'
        ? [
            {
              sessionId: 'shared-session',
              workspaceCwd: cwd,
              displayName: 'Secondary shared',
              isPinned: true,
            },
          ]
        : [],
    );

    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const secondaryRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('Secondary shared'));
    expect(secondaryRow).toBeDefined();
    await act(async () => {
      secondaryRow?.dispatchEvent(
        new MouseEvent('dblclick', { bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('input')).not.toBeNull();

    connection.workspaceCwd = '/tmp/project';
    await act(async () => {
      renderSidebar({ lockedWorkspaceCwd: '/tmp/project' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('Primary shared');
    expect(container.querySelector('input')).toBeNull();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
  });

  // 【補足】ロック表示ではそのワークスペースだけを表示し、追加/削除などの登録操作を出さないこと。
  it('shows only the locked workspace without registration controls', () => {
    renderSidebar({ lockedWorkspaceCwd: '/tmp/other' });

    expect(container.textContent).toContain('other');
    expect(container.textContent).not.toContain('project');
    expect(container.textContent).not.toContain('danger');
    expect(
      container.querySelector('button[aria-label="Add workspace"]'),
    ).toBeNull();
    expect(workspaceAction('/tmp/other')).toBeUndefined();
  });

  // 【補足】lockedWorkspace.render による独自の行表示は、ロック時だけ使われること。
  it('uses custom workspace row content only when the workspace is locked', async () => {
    const render = vi.fn((ws: DaemonWorkspaceCapability) => (
      <span data-testid="custom-workspace">Custom {ws.cwd}</span>
    ));
    const lockedWorkspace = { render };

    renderSidebar({ lockedWorkspace });
    expect(render).not.toHaveBeenCalled();
    expect(container.textContent).toContain('project');

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      lockedWorkspace,
    });
    expect(render).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'secondary', cwd: '/tmp/other' }),
      { expanded: true },
    );
    expect(
      container.querySelector('[data-testid="custom-workspace"]')?.textContent,
    ).toBe('Custom /tmp/other');
    expect(
      container
        .querySelector('[data-testid="custom-workspace"]')
        ?.closest('button')
        ?.parentElement?.querySelectorAll('button'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('project');

    await act(async () => {
      click(
        container
          .querySelector('[data-testid="custom-workspace"]')!
          .closest('button')!,
      );
      await Promise.resolve();
    });
    expect(render).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'secondary', cwd: '/tmp/other' }),
      { expanded: false },
    );
  });

  // 【補足】デーモンが workspace_runtime_removal を公開していなければ Remove を出さないこと。
  it('hides removal when the daemon does not publish the feature', () => {
    connection.capabilities = {
      ...capabilities,
      features: ['multi_workspace_sessions'],
    };
    renderSidebar();

    // The trusted row keeps its other workspace actions (including the
    // display-order moves); only Remove is gone.
    // 【訳】信頼済みの行は他のワークスペース操作（表示順の移動を含む）を保ち、Remove だけが消える。
    const trigger = workspaceAction('/tmp/other');
    expect(trigger).toBeDefined();
    act(() => click(trigger!));
    // Positive half first: the menu really opened with the surviving actions.
    // 【訳】まず肯定側の確認: メニューが実際に開き、残る操作が表示されていること。
    expect(menuItemLabels()).toEqual([
      'Copy path',
      'New session',
      'Move up',
      'Move down',
      'Reload runtime',
    ]);
    expect(
      document.body.querySelector(
        '[aria-label="Remove workspace: /tmp/other"]',
      ),
    ).toBeNull();
    // An untrusted row has nothing but removal to offer.
    // 【訳】未信頼の行には削除以外に提供できる操作がない。
    expect(workspaceAction('/tmp/danger')).toBeUndefined();
  });

  // 【補足】未信頼でも removable なワークスペースには Remove を出すこと（登録解除は信頼不要）。
  it('exposes removal for an untrusted removable workspace', () => {
    renderSidebar();

    const trigger = workspaceAction('/tmp/danger');
    expect(trigger).toBeDefined();

    act(() => click(trigger!));
    const item = document.body.querySelector(
      '[aria-label="Remove workspace: /tmp/danger"]',
    );
    const menu = item?.closest('[data-slot="dropdown-menu-content"]');
    expect(menu?.classList.contains('w-auto')).toBe(true);
    expect(menu?.classList.contains('min-w-40')).toBe(true);
    // Untrusted: no runtime to ask, so only Copy path and Remove.
    // 【訳】未信頼: 問い合わせるランタイムが無いので、Copy path と Remove だけ。
    expect(menuItemLabels()).toEqual(['Copy path', 'Remove workspace']);
  });

  // 【補足】primary（接続が載っているランタイム）のメニューには絶対に Remove を出さないこと。
  it('never offers removal on the primary workspace menu', () => {
    // Even if a daemon reported the bound workspace as removable, the row
    // must not offer to remove the runtime the connection lives in.
    // 【訳】仮にデーモンが束縛中のワークスペースを removable と報告しても、
    // 接続が載っているランタイム自体を削除する操作を行に出してはならない。
    renderSidebar({
      workspaces: capabilities.workspaces.map((entry) =>
        entry.id === 'primary' ? { ...entry, removable: true } : entry,
      ),
    });

    const trigger = workspaceAction('/tmp/project');
    expect(trigger).toBeDefined();
    act(() => click(trigger!));
    const labels = menuItemLabels();
    expect(labels).toContain('Copy path');
    expect(labels).toContain('New session');
    expect(labels).toContain('Reload runtime');
    expect(labels).not.toContain('Remove workspace');
    expect(labels).not.toContain('Rename…');
  });

  // 【補足】動的登録対応のデーモンでのみ Rename を出し、レジストリ経由で保存すること。
  it('offers rename only on dynamic-registration daemons and saves through the registry', async () => {
    renderSidebar();
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).not.toContain('Rename…');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce({
      id: 'secondary',
      cwd: '/tmp/other',
      displayName: 'Other API',
      primary: false,
      trusted: true,
    });
    renderSidebar();
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = document.body.querySelector<HTMLElement>(
      '[role="menuitem"][data-highlighted], [role="menuitem"]',
    );
    expect(rename?.textContent).toBe('Rename…');
    act(() => click(rename!));

    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    expect(input).not.toBeNull();
    expect(input!.placeholder).toBe('other');
    act(() => setInputValue(input!, ' Other API '));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(workspaceActions.updateWorkspace).toHaveBeenCalledWith('secondary', {
      displayName: 'Other API',
    });
    expect(workspace.refreshCapabilities).toHaveBeenCalled();
    expect(document.querySelector('#workspace-display-name')).toBeNull();
  });

  // 【補足】ランタイム再読み込み（reload）が、クリックしたワークスペースのクライアントで実行されること。
  it('reloads a workspace runtime through its qualified client', async () => {
    const reload = vi.fn().mockResolvedValue({
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys: [],
      childReloaded: true,
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    // Only the clicked workspace's handle carries `reload`, so a call routed
    // through any other cwd cannot find it.
    // 【訳】クリックしたワークスペースのハンドルだけが `reload` を持つので、
    // 他の cwd 経由で呼ばれた場合は見つからず失敗する（誤ルーティングの検出）。
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      ...(cwd === '/tmp/other' ? { reload } : {}),
    }));
    const onError = vi.fn();
    renderSidebar({ onError });
    const handleCallsBefore = workspace.client.workspaceByCwd.mock.calls.filter(
      ([cwd]) => cwd === '/tmp/other',
    ).length;
    act(() => click(workspaceAction('/tmp/other')!));
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Reload runtime');
    expect(item).toBeDefined();
    await act(async () => {
      click(item!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    // A successful reload bumps the reload token, so the row's per-workspace
    // queries (sessions, git, overview) refetch instead of waiting a tick.
    // 【訳】reload が成功すると reload トークンが進み、行のワークスペース別クエリ
    // （セッション、git、概要）が次の tick を待たずに再取得される。
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      workspace.client.workspaceByCwd.mock.calls.filter(
        ([cwd]) => cwd === '/tmp/other',
      ).length,
    ).toBeGreaterThan(handleCallsBefore + 1);
  });

  // 【補足】クライアントが reload に対応していない場合はエラーとして報告すること。
  it('reports a runtime reload the client cannot perform', async () => {
    // The default fixture handle has no reload method (older SDK).
    // 【訳】既定のフィクスチャのハンドルには reload メソッドが無い（古い SDK を想定）。
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Reload runtime');
    await act(async () => {
      click(item!);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe(
      'Failed to reload workspace runtime',
    );
  });

  // 【補足】表示中のパスをコピーでき、SSH（リモート）時はローカルで開く系の操作を制限すること。
  it.each([false, true])(
    'copies the displayed workspace path and limits local open actions (SSH=%s)',
    async (remote) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          'workspace_local_open',
          'workspace_local_terminal',
        ],
        workspaces: capabilities.workspaces.map((ws) =>
          ws.cwd === '/tmp/other' && remote
            ? {
                ...ws,
                ssh: { host: 'host', port: 2222, directory: '/srv/project' },
              }
            : ws,
        ),
      };
      workspace.capabilities = connection.capabilities;
      const writeText = vi.fn().mockResolvedValue(undefined);
      const previousClipboard = Object.getOwnPropertyDescriptor(
        navigator,
        'clipboard',
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const onError = vi.fn();
      try {
        renderSidebar({ onError });
        act(() =>
          click(workspaceAction(remote ? 'host:2222:' : '/tmp/other')!),
        );
        expect(menuItemLabels().includes('Open folder')).toBe(!remote);
        expect(menuItemLabels().includes('Open terminal')).toBe(!remote);
        const copy = () =>
          Array.from(
            document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
          ).find((element) => element.textContent === 'Copy path');
        await act(async () => {
          click(copy()!);
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledWith(
          remote ? '/srv/project' : '/tmp/other',
        );
        expect(onError).not.toHaveBeenCalled();

        writeText.mockRejectedValueOnce(new Error('denied'));
        act(() =>
          click(workspaceAction(remote ? 'host:2222:' : '/tmp/other')!),
        );
        await act(async () => {
          click(copy()!);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]?.[1]).toBe(
          'Failed to copy workspace path',
        );
      } finally {
        // Put the shared jsdom stub back rather than leaving a hole behind.
        // 【訳】共有の jsdom スタブを元に戻し、穴を残さないようにする。
        if (previousClipboard) {
          Object.defineProperty(navigator, 'clipboard', previousClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
      }
    },
  );

  // 【補足】デーモンが rename を拒否したらダイアログを開いたままにし、再読み込みもしないこと。
  it('keeps the rename dialog open and skips the refresh when the daemon rejects', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockRejectedValueOnce(new Error('boom'));
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBe('Failed to rename workspace');
    // The typed name survives for a retry, and nothing was refreshed.
    // 【訳】入力した名前は再試行用に残り、何も再読み込みされていない。
    expect(
      document.querySelector<HTMLInputElement>('#workspace-display-name')
        ?.value,
    ).toBe('Other API');
    expect(workspace.refreshCapabilities).not.toHaveBeenCalled();
  });

  // 【補足】worktree タスク（git worktree で新規作業）は、git ブランチを報告するワークスペースにだけ出すこと。
  it('offers a worktree task only on workspaces that report a git branch', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi.fn().mockResolvedValue({
        v: 2,
        workspaceCwd: cwd,
        // Only the secondary workspace is a git repository here.
        // 【訳】ここでは secondary ワークスペースだけが git リポジトリ。
        branch: cwd === '/tmp/other' ? 'main' : null,
      }),
    }));
    const onNewSession = vi.fn(() => true);
    const onNewWorktreeSession = vi.fn();
    renderSidebar({
      onNewSession,
      onNewWorktreeSession,
      workspaces: [
        ...capabilities.workspaces,
        // Trusted and removable, but not a git repository.
        // 【訳】信頼済み・削除可だが git リポジトリではない。
        {
          id: 'plain',
          cwd: '/tmp/plain',
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => click(workspaceAction('/tmp/other')!));
    await act(async () => {
      await Promise.resolve();
    });
    expect(menuItemLabels()).toContain('New worktree session');
    const worktree = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New worktree session');
    act(() => click(worktree!));
    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/other');
    await act(async () => {
      await Promise.resolve();
    });
    act(() => click(workspaceAction('/tmp/project')!));
    expect(menuItemLabels()).toContain('New session');
    expect(menuItemLabels()).not.toContain('New worktree session');
    const primaryNewTask = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New session');
    act(() => click(primaryNewTask!));
    expect(onNewSession).toHaveBeenCalledWith('/tmp/project');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    // A trusted secondary workspace without a branch gets no worktree entry
    // either — the gate is the branch, not the primary flag.
    // 【訳】ブランチの無い信頼済み secondary も worktree 項目を持たない。
    // 条件は primary かどうかではなくブランチの有無である。
    act(() => click(workspaceAction('/tmp/plain')!));
    expect(menuItemLabels()).toContain('New session');
    expect(menuItemLabels()).not.toContain('New worktree session');
  });

  // 【補足】primary の worktree タスクには、明示的な primary の cwd を渡すこと。
  it('passes the explicit primary cwd to a primary workspace worktree task', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi.fn().mockResolvedValue({
        v: 2,
        workspaceCwd: cwd,
        branch: 'main',
      }),
    }));
    const onNewWorktreeSession = vi.fn();
    renderSidebar({ onNewWorktreeSession });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      click(workspaceAction('/tmp/project')!);
    });
    const worktree = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'New worktree session');
    act(() => click(worktree!));

    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/project');
  });

  // 【補足】rename 後の capabilities 再取得が失敗しても、収束済み（完了）として扱うこと。
  it('treats a failed capabilities refresh after a rename as converged', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce({
      id: 'secondary',
      cwd: '/tmp/other',
      displayName: 'Other API',
      primary: false,
      trusted: true,
    });
    workspace.refreshCapabilities.mockRejectedValueOnce(new Error('offline'));
    const onError = vi.fn();
    renderSidebar({ onError });
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceActions.updateWorkspace).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#workspace-display-name')).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】独自ヘッダーでロックされたワークスペースでは git 状態をポーリングしないこと。
  it('polls no git status for a locked workspace with a custom header', async () => {
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '/tmp/other', branch: 'main' });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      lockedWorkspace: { render: () => <span>custom header</span> },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('custom header');
    expect(workspaceAction('/tmp/other')).toBeUndefined();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  // 【補足】メニューを開いている間は、ホバーが外れても操作ボタンの枠を表示し続けること。
  it('keeps the action wrapper visible while its menu is open', () => {
    renderSidebar();
    const trigger = workspaceAction('/tmp/other')!;
    const wrapper = trigger.closest<HTMLElement>(
      '[class*="workspaceHeaderActions"]',
    )!;
    const row = wrapper.parentElement!;
    // React synthesizes onMouseEnter/onMouseLeave from mouseover/mouseout.
    // 【訳】React は onMouseEnter/onMouseLeave を mouseover/mouseout から合成する。
    const hover = (over: boolean) =>
      act(() => {
        row.dispatchEvent(
          new MouseEvent(over ? 'mouseover' : 'mouseout', {
            bubbles: true,
            relatedTarget: null,
          }),
        );
      });
    hover(true);
    expect(wrapper.style.visibility).toBe('visible');
    act(() => click(trigger));
    expect(menuItemLabels().length).toBeGreaterThan(0);
    // The pointer moves onto the portalled menu and focus leaves the row.
    // 【訳】ポインタがポータル描画されたメニューへ移り、フォーカスが行から外れる。
    hover(false);
    act(() => {
      trigger.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(wrapper.style.visibility).toBe('visible');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(menuItemLabels()).toEqual([]);
    hover(false);
    act(() => {
      trigger.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
      );
    });
    expect(wrapper.style.visibility).toBe('hidden');
  });

  // 【補足】worktree タスクの二重送信を防ぎ、成功時に再読み込みすること。
  it('guards the worktree task against double submission and refreshes on success', async () => {
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit: vi
        .fn()
        .mockResolvedValue({ v: 2, workspaceCwd: cwd, branch: 'main' }),
    }));
    let resolveCreate: (created: boolean) => void = () => {};
    const onNewWorktreeSession = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    renderSidebar({ onNewWorktreeSession });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const clickWorktree = async () => {
      await act(async () => {
        click(workspaceAction('/tmp/other')!);
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((element) => element.textContent === 'New worktree session');
      expect(item).toBeDefined();
      act(() => click(item!));
    };
    await clickWorktree();
    await clickWorktree();
    expect(onNewWorktreeSession).toHaveBeenCalledTimes(1);
    expect(onNewWorktreeSession).toHaveBeenCalledWith('/tmp/other');
    const catalogCallsBefore = refreshWorkspaceSessionCatalog.mock.calls.length;
    await act(async () => {
      resolveCreate(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(refreshWorkspaceSessionCatalog.mock.calls.length).toBeGreaterThan(
      catalogCallsBefore,
    );
    expect(refreshWorkspaceSessionCatalog).toHaveBeenLastCalledWith(
      '/tmp/other',
    );
  });

  // 【補足】ロック中で差分ハンドラが無い場合も git 状態をポーリングしないこと。
  it('polls no git status for a locked workspace without a diff handler', async () => {
    const workspaceGit = vi
      .fn()
      .mockResolvedValue({ v: 2, workspaceCwd: '/tmp/other', branch: 'main' });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceGit,
    }));
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onNewWorktreeSession: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // No menu under lock, so no consumer of the branch: nothing polled.
    // 【訳】ロック中はメニューが無く、ブランチ情報の利用者がいないので何もポーリングしない。
    expect(workspaceAction('/tmp/other')).toBeUndefined();
    expect(workspaceGit).not.toHaveBeenCalled();
  });

  // 【補足】workspaceOverview.items で埋め込み側が選んだ項目（facet）だけを取得・表示すること。
  it('fetches and shows only the facets the embedder selected', async () => {
    const mcpServer = {
      kind: 'mcp_server',
      name: 'github',
      status: 'ok',
      transport: 'stdio',
      disabled: false,
      mcpStatus: 'connected',
    };
    const workspaceMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      discoveryState: 'completed',
      servers: [mcpServer],
    });
    const workspaceSkills = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      skills: [],
    });
    const previous = workspace.client.workspaceByCwd.getMockImplementation();
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(previous?.(cwd) ?? {}),
      workspaceMcp,
      workspaceSkills,
    }));
    renderSidebar({ workspaceOverview: { items: ['mcp'] } });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(workspaceMcp).not.toHaveBeenCalled();
    expect(workspaceSkills).not.toHaveBeenCalled();

    // Hovering the header lists only the selected facet in the popover.
    // 【訳】見出しにホバーすると、ポップオーバーには選択された項目だけが並ぶ。
    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('other'));
    vi.useFakeTimers();
    await act(async () => {
      header?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    vi.useRealTimers();
    const rows = document.querySelectorAll(
      '[role="dialog"] [data-web-shell-workspace-overview]',
    );
    expect(workspaceMcp).toHaveBeenCalledTimes(1);
    expect(workspaceSkills).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('data-web-shell-workspace-overview')).toBe(
      'mcp',
    );
    expect(rows[0]?.textContent).toBe('MCP1/1');
  });

  // 【補足】メニュー選択後のフォーカス復元で、詳細ポップオーバーが再び開かないこと。
  it('does not reopen the details popover after a workspace menu selection', async () => {
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
    ).find((button) => button.textContent?.includes('other'));
    expect(header).toBeDefined();

    // Hover opens the workspace details popover (300 ms delay, real timers
    // so Radix's focus-restore rAF behaves like production).
    // 【訳】ホバーでワークスペース詳細ポップオーバーを開く（300 ms 遅延。本物のタイマーを使い、
    // Radix のフォーカス復元の requestAnimationFrame が本番と同じく動くようにする）。
    await act(async () => {
      header!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // Open the workspace menu (this closes the popover) and pick an item.
    // 【訳】ワークスペースメニューを開き（これでポップオーバーは閉じる）、項目を選ぶ。
    await act(async () => {
      click(workspaceAction('/tmp/other')!);
      await Promise.resolve();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Copy path');
    expect(item).toBeDefined();
    await act(async () => {
      click(item!);
      await Promise.resolve();
    });

    // Radix restoring focus to the trigger inside the focus-open anchor must
    // not reopen the details popover 300 ms later.
    // 【訳】Radix がフォーカス起点のアンカー内のトリガーへフォーカスを戻しても、
    // 300 ms 後に詳細ポップオーバーが再オープンしてはならない。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】Projects 見出しの横に登録ワークスペース数を表示すること。
  it('counts the registered workspaces next to the Projects label', () => {
    renderSidebar();
    const badge = container.querySelector<HTMLElement>(
      '[class*="projectsHeaderCount"]',
    );
    expect(badge?.textContent).toBe('3');
    expect(badge?.getAttribute('aria-label')).toBe('3 workspaces');

    renderSidebar({ workspaces: [capabilities.workspaces[0]!] });
    expect(
      container.querySelector('[class*="projectsHeaderCount"]'),
    ).toBeNull();
  });

  // 【補足】Rename は登録（registration）に基づく行にだけ出すこと。
  it('offers rename on registration-backed rows only', () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    renderSidebar();
    // The bound (primary) workspace has no registration to persist a name.
    // 【訳】束縛中（primary）のワークスペースには、名前を保存する登録情報が無い。
    act(() => click(workspaceAction('/tmp/project')!));
    expect(menuItemLabels()).not.toContain('Rename…');
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    // Trust is not required: the name is registry metadata.
    // 【訳】信頼は不要: 名前はレジストリのメタデータにすぎない。
    act(() => click(workspaceAction('/tmp/danger')!));
    expect(menuItemLabels()).toEqual([
      'Rename…',
      'Copy path',
      'Remove workspace',
    ]);
  });

  // 【補足】rename 後、行に新しい表示名が出ること。
  it('shows the new display name on the row after a rename', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'dynamic_workspace_registration'],
    };
    const renamed = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) =>
        entry.id === 'secondary'
          ? { ...entry, displayName: 'Other API' }
          : entry,
      ),
    };
    workspaceActions.updateWorkspace.mockResolvedValueOnce(
      renamed.workspaces[1],
    );
    // The refresh lands the updated catalog the sidebar renders rows from.
    // 【訳】再読み込みで、サイドバーが行を描画する元となる更新済みカタログが届く。
    workspace.refreshCapabilities.mockImplementationOnce(async () => {
      workspace.capabilities = renamed;
      return renamed;
    });
    renderSidebar();
    expect(container.textContent).toContain('other');
    expect(container.textContent).not.toContain('Other API');
    act(() => click(workspaceAction('/tmp/other')!));
    const rename = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent === 'Rename…');
    act(() => click(rename!));
    const input = document.querySelector<HTMLInputElement>(
      '#workspace-display-name',
    );
    act(() => setInputValue(input!, 'Other API'));
    await act(async () => {
      input!.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('#workspace-display-name')).toBeNull();
    expect(container.textContent).toContain('Other API');
  });

  // 【補足】workspaceOverview=false なら、見出しは単純なフォルダ表示のままにすること。
  it('keeps plain folder headers when the overview is switched off', () => {
    renderSidebar({ workspaceOverview: false });
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-sessions]'),
    ).toBeNull();
    expect(
      container.querySelector('[class*="projectsHeaderCount"]'),
    ).toBeNull();
    // The menu still offers the non-overview actions.
    // 【訳】メニューには概要以外の操作は引き続き表示される。
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Copy path');
    expect(menuItemLabels()).toContain('Reload runtime');
  });

  // 【補足】機能フラグに応じた管理ページ（MCP/Skills/Extensions/Channels/Settings 等）を primary と secondary で開け、
  // 未信頼ワークスペースには代わりに Trust（信頼する）を出すこと。
  it('opens capability-gated management pages for trusted primary and secondary workspaces and offers Trust for untrusted workspaces', async () => {
    const onOpenWorkspaceManagement = vi.fn();
    const grantWorkspaceTrust = vi.fn().mockResolvedValue({ ok: true });
    const baseWorkspaceByCwd = workspace.client.workspaceByCwd;
    workspace.client.workspaceByCwd = vi.fn((cwd: string) => ({
      ...baseWorkspaceByCwd(cwd),
      grantWorkspaceTrust,
    }));
    connection.capabilities = {
      ...connection.capabilities,
      features: [
        ...(connection.capabilities.features ?? []),
        'workspace_trust_grant',
      ],
    };
    renderSidebar({ onOpenWorkspaceManagement });

    // Without workspace_skills_config_runtime or channel_management, a
    // secondary trusted workspace exposes MCP, Extensions and Settings only.
    // 【訳】workspace_skills_config_runtime も channel_management も無い場合、
    // 信頼済み secondary が出せるのは MCP、Extensions、Settings だけ。
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('MCP');
    expect(menuItemLabels()).toContain('Extensions');
    expect(menuItemLabels()).toContain('Settings');
    expect(menuItemLabels()).not.toContain('Skills');
    expect(menuItemLabels()).not.toContain('Channels');
    const secondaryMcp = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.startsWith('MCP'));
    expect(secondaryMcp).toBeDefined();
    act(() => click(secondaryMcp!));
    expect(onOpenWorkspaceManagement).toHaveBeenCalledWith('mcp', '/tmp/other');

    // Primary still exposes its full management list.
    // 【訳】primary は引き続き全管理項目を出す。
    act(() => click(workspaceAction('/tmp/project')!));
    const primaryMcp = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.startsWith('MCP'));
    expect(primaryMcp).toBeDefined();
    act(() => click(primaryMcp!));
    expect(onOpenWorkspaceManagement).toHaveBeenCalledWith(
      'mcp',
      '/tmp/project',
    );

    // Untrusted workspace exposes Trust instead of management entries.
    // 【訳】未信頼ワークスペースは管理項目の代わりに Trust を出す。
    act(() => click(workspaceAction('/tmp/danger')!));
    expect(menuItemLabels()).not.toContain('MCP');
    expect(menuItemLabels()).toContain('Trust workspace');
    const trustItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((element) => element.textContent?.trim() === 'Trust workspace');
    expect(trustItem).toBeDefined();
    await act(async () => {
      click(trustItem!);
      await Promise.resolve();
    });
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/danger');
    expect(grantWorkspaceTrust).toHaveBeenCalledTimes(1);

    // Enabling split skills and channels surfaces both on secondary rows.
    // 【訳】split 版の skills と channels を有効にすると、secondary の行にも両方が出る。
    connection.capabilities = {
      ...connection.capabilities,
      features: [
        ...(connection.capabilities.features ?? []),
        'workspace_skills_config_runtime',
        'channel_management',
      ],
    };
    workspace.capabilities = {
      ...workspace.capabilities,
      features: [
        ...(workspace.capabilities.features ?? []),
        'workspace_skills_config_runtime',
        'channel_management',
      ],
    };
    renderSidebar({ onOpenWorkspaceManagement });
    act(() => click(workspaceAction('/tmp/other')!));
    expect(menuItemLabels()).toContain('Skills');
    expect(menuItemLabels()).toContain('Channels');
  });

  // 【補足】選択中のワークスペースを削除したら、選択が primary に戻り（onSelectWorkspace(undefined)）、カタログ無効化と capabilities 再取得が走ること。
  it('removes the selected workspace and falls back to primary', async () => {
    const onSelectWorkspace = vi.fn();
    renderSidebar({
      selectedWorkspaceCwd: '/tmp/danger',
      onSelectWorkspace,
    });
    openRemoval('/tmp/danger');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(workspaceActions.removeWorkspace).toHaveBeenCalledWith('untrusted', {
      force: false,
    });
    expect(onSelectWorkspace).toHaveBeenCalledWith(undefined);
    expect(invalidateSessionCatalog).toHaveBeenCalledWith('/tmp/danger');
    expect(workspace.refreshCapabilities).toHaveBeenCalled();
  });

  // 【補足】削除がデーモンから 409 workspace_busy で拒否された場合、使用状況（セッション数等）を表示し、
  // 現在セッションのワークスペースなら「Force remove（強制削除）」を無効化すること。
  it('shows activity and blocks force for the current session workspace', async () => {
    connection.sessionId = 'active-session';
    connection.workspaceCwd = '/tmp/other';
    workspaceActions.removeWorkspace.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'workspace_busy',
          activity: {
            sessions: 1,
            activePrompts: 1,
            pendingSessionStarts: 0,
            acpConnections: 1,
            memoryTasks: 0,
            channelWorkers: 0,
          },
        },
        'busy',
      ),
    );
    renderSidebar();
    openRemoval('/tmp/other');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(document.body.textContent).toContain('Sessions: 1');
    expect(document.body.textContent).toContain(
      'Switch to another workspace or close the current session',
    );
    expect(dialogButton('Force remove').disabled).toBe(true);
    // The hook's blockForce wiring refuses a stale or programmatic
    // invocation even past the disabled attribute: call the button's
    // handler directly, as a stale reference would.
    // 【訳】フックの blockForce 配線は、disabled 属性を回避した古い参照やプログラムからの呼び出しも拒否する。
    // 古い参照がやるのと同じように、ボタンのハンドラを直接呼んで確かめる。
    // 【補足】__reactProps* は React が DOM 要素に付ける内部プロパティ。テストのためにあえて触っている。
    const force = dialogButton('Force remove');
    const propsKey = Object.keys(force).find((key) =>
      key.startsWith('__reactProps'),
    )!;
    const forceProps = (force as unknown as Record<string, unknown>)[
      propsKey
    ] as { onClick: () => void };
    await act(async () => {
      forceProps.onClick();
      await Promise.resolve();
    });
    expect(workspaceActions.removeWorkspace).toHaveBeenCalledTimes(1);
  });

  // 【補足】Voice（音声）セッションだけが活動中の場合も使用状況を表示し、現在セッションではないので強制削除は有効のままであること。
  it('shows Voice-only activity before offering force removal', async () => {
    workspaceActions.removeWorkspace.mockRejectedValueOnce(
      new DaemonHttpError(
        409,
        {
          code: 'workspace_busy',
          activity: {
            sessions: 0,
            activePrompts: 0,
            pendingSessionStarts: 0,
            acpConnections: 0,
            memoryTasks: 0,
            channelWorkers: 0,
            voiceSessions: 1,
          },
        },
        'busy',
      ),
    );
    renderSidebar();
    openRemoval('/tmp/other');

    await act(async () => click(dialogButton('Remove workspace')));

    expect(document.body.textContent).toContain('Voice sessions: 1');
    expect(dialogButton('Force remove').disabled).toBe(false);
  });
});

// 【補足】primary 以外（secondary）のセッションのアーカイブ/復元を検証する。操作がそのワークスペースの
// クライアントへ送られ、完了後にアクティブ/アーカイブ両方のカタログが再同期（reconcile）されることが要点。
describe('WebShellSidebar non-primary archive', () => {
  // 【補足】secondary のアーカイブが secondary のクライアント経由で行われ、primary の reload は呼ばれず、secondary の両一覧が再取得されること。
  it('archives a trusted secondary session and reconciles its workspace catalogs', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd === '/tmp/other' && options?.archiveState === 'active') {
        return [
          {
            sessionId: 'secondary-active',
            workspaceCwd: cwd,
            displayName: 'Secondary active',
          },
        ];
      }
      return [];
    });
    archiveSessionsData.mockResolvedValue({
      archived: ['secondary-active'],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });

    renderSidebar({
      sessionActions: { items: ['archive'], inlineItems: [] },
    });
    await expandWorkspace('other');
    await openArchiveSettings();
    const archiveButton = archiveButtonFor('Secondary active');
    expect(archiveButton).toBeUndefined();
    const menuItems = await openSessionMenuItems('Secondary active');
    expect(menuItems).toEqual(['Archive']);
    const archiveItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive');
    expect(archiveItem).toBeDefined();

    await act(async () => {
      click(archiveItem!);
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/other');
    expect(archiveSessionsData).toHaveBeenCalledWith(['secondary-active']);
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'archived',
      ),
    ).toBe(true);
  });

  // 【補足】一部だけ復元に失敗した場合もエラーを表示し、すべてのカタログを再同期すること。
  it('surfaces a partial restore error and reconciles every catalog', async () => {
    const onError = vi.fn();
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd === '/tmp/other' && options?.archiveState === 'archived') {
        return [
          {
            sessionId: 'secondary-archived',
            workspaceCwd: cwd,
            displayName: 'Secondary archived',
            isArchived: true,
          },
        ];
      }
      return [];
    });
    unarchiveSessionsData.mockResolvedValue({
      unarchived: ['secondary-archived'],
      alreadyActive: [],
      notFound: [],
      errors: [
        {
          sessionId: 'secondary-archived',
          error: 'scheduled task restore failed',
        },
      ],
    });

    renderSidebar({ onError });
    await expandWorkspace('other');
    await openArchiveSettings();
    const restoreItem = inlineSessionAction('Secondary archived', 'Restore');
    expect(restoreItem).toBeDefined();

    await act(async () => {
      click(restoreItem!);
      await unarchiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(unarchiveSessionsData).toHaveBeenCalledWith(['secondary-archived']);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'scheduled task restore failed' }),
      'Failed to restore session',
    );
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
  });

  // 【補足】secondary の一括操作でエラーが返ってもエラーを表示し、カタログは再同期すること。
  it('surfaces secondary batch errors and still reconciles catalogs', async () => {
    const onError = vi.fn();
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-error',
              workspaceCwd: cwd,
              displayName: 'Secondary error',
            },
          ]
        : [],
    );
    archiveSessionsData.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: [],
      errors: [
        {
          sessionId: 'secondary-error',
          error: 'agent close failed',
        },
      ],
    });

    renderSidebar({
      onError,
      sessionActions: { inlineItems: ['pin'] },
    });
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary error', 'Archive');
    await act(async () => {
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'agent close failed' }),
      'Failed to archive session',
    );
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.filter(
        ([cwd, options]) =>
          cwd === '/tmp/other' && options?.archiveState === 'active',
      ).length,
    ).toBeGreaterThan(1);
  });

  // 【補足】primary のアーカイブは許可するが、複数ワークスペース用の機能が無ければ secondary のアーカイブは出さないこと。
  it('allows primary archive but gates secondary archive without the plural capability', async () => {
    connection.capabilities = {
      ...capabilities,
      features: ['session_archive'],
    };
    active.sessions.push({
      sessionId: 'primary-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary active',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-active',
              workspaceCwd: cwd,
              displayName: 'Secondary active',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    expect(await openSessionMenuItems('Primary active')).toContain('Archive');
    expect(sessionAction('Secondary active')).toBeUndefined();
    await openArchiveSettings();
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([, options]) => options?.archiveState === 'archived',
      ),
    ).toBe(false);
  });

  // 【補足】ターン実行中（応答生成中）のセッションではアーカイブ項目を無効化すること。
  it('disables the archive menu item while a session has a running turn', async () => {
    active.sessions.push({
      sessionId: 'primary-running',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary running',
      hasActivePrompt: true,
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const trigger = sessionAction('Primary running');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    const archiveItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent === 'Archive');
    expect(archiveItem).toBeDefined();
    expect(archiveItem?.getAttribute('data-disabled')).not.toBeNull();
    expect(archiveItem?.title).toBe(
      'A running session cannot be archived; archiving would stop its work',
    );

    await act(async () => {
      click(archiveItem!);
      await Promise.resolve();
    });
    expect(active.archiveSession).not.toHaveBeenCalled();
  });

  // 【補足】session_archive 機能が無ければアーカイブ関連 UI を出さないこと。
  it('hides archive UI when session_archive is absent', async () => {
    connection.capabilities = {
      ...capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-active',
              workspaceCwd: cwd,
              displayName: 'Secondary active',
            },
          ]
        : [],
    );

    renderSidebar();
    await expandWorkspace('other');
    expect(await openSessionMenuItems('Secondary active')).not.toContain(
      'Archive',
    );
    expect(container.textContent).not.toContain('Archived');
  });

  // 【補足】ロック中の未信頼 secondary のアクティブ行は読み取り専用（操作なし）であること。
  it('keeps a locked untrusted secondary active row read-only', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/danger' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'untrusted-active',
              workspaceCwd: cwd,
              displayName: 'Untrusted active',
            },
          ]
        : [],
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/danger',
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('danger');
    expect(container.textContent).toContain('Untrusted active');
    expect(sessionAction('Untrusted active')).toBeUndefined();
    expect(inlineSessionAction('Untrusted active', 'Pin')).toBeUndefined();
    expect(inlineSessionAction('Untrusted active', 'Delete')).toBeUndefined();
    expect(archiveButtonFor('Untrusted active')).toBeUndefined();
    expect(archiveSessionsData).not.toHaveBeenCalled();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(updateSessionOrganization).not.toHaveBeenCalled();
  });

  // 【補足】未信頼 primary のアクティブ行も読み取り専用で、操作が一切出ないこと。
  it('keeps an untrusted primary active row read-only and action-free', async () => {
    connection.sessionId = 'untrusted-primary-active';
    connection.workspaceCwd = '/tmp/project';
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
      ],
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    active.sessions.push({
      sessionId: 'untrusted-primary-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted primary active',
    });

    renderSidebar({
      sessionActions: {
        items: [
          'details',
          'rename',
          'pin',
          'group',
          'archive',
          'export',
          'delete',
        ],
        inlineItems: ['rename', 'pin', 'export', 'delete'],
      },
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Untrusted primary active');
    // Active read-only rows have no action menu.
    // 【訳】アクティブな読み取り専用行にはアクションメニューが無い。
    expect(sessionAction('Untrusted primary active')).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Pin'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Delete'),
    ).toBeUndefined();
    expect(
      inlineSessionAction(
        'Untrusted primary active',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary active', 'Rename'),
    ).toBeUndefined();
    expect(archiveButtonFor('Untrusted primary active')).toBeUndefined();
    expect(sessionActions.renameSession).not.toHaveBeenCalled();
    expect(active.archiveSession).not.toHaveBeenCalled();
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.exportSession).not.toHaveBeenCalled();
  });

  // 【補足】ロック中 secondary の削除でエラーが出ても、primary にフォールバックせずエラーを表示すること。
  it('surfaces a locked-secondary delete item error without falling back to primary', async () => {
    const onError = vi.fn();
    deleteSessionsData.mockResolvedValue({
      removed: [],
      notFound: [],
      errors: [
        {
          sessionId: 'locked-delete-error',
          error: 'daemon denied delete',
        },
      ],
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'locked-delete-error',
              workspaceCwd: cwd,
              displayName: 'Locked delete error',
            },
          ]
        : [],
    );

    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onError,
      sessionActions: { items: ['delete'], inlineItems: ['delete'] },
    });
    await ensureWorkspaceExpanded('other');
    const deleteButton = inlineSessionAction('Locked delete error', 'Delete');
    expect(deleteButton).toBeDefined();

    await act(async () => {
      click(deleteButton!);
      await Promise.resolve();
    });
    await act(async () => {
      click(dialogButton('Delete'));
      await deleteSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(deleteSessionsData).toHaveBeenCalledWith(['locked-delete-error']);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'daemon denied delete' }),
      'Failed to delete session',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
    expect(inlineSessionAction('Locked delete error', 'Delete')?.disabled).toBe(
      false,
    );
  });

  // 【補足】secondary のアーカイブが冪等（idempotent: 既にアーカイブ済み）だった場合、現在の sessionId と
  // 同じ ID でも（別ワークスペースなので）成功として扱い、エラーにしないこと。
  it('treats an idempotent secondary archive as success despite a matching current id', async () => {
    const onError = vi.fn();
    connection.sessionId = 'shared-session';
    connection.workspaceCwd = '/tmp/project';
    active.sessions.push({
      sessionId: 'shared-session',
      displayName: 'Legacy primary shared',
    } as DaemonSessionSummary);
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'shared-session',
              workspaceCwd: cwd,
              displayName: 'Secondary shared',
            },
          ]
        : [],
    );
    archiveSessionsData.mockResolvedValue({
      archived: [],
      alreadyArchived: ['shared-session'],
      notFound: [],
      errors: [],
    });

    renderSidebar({
      onError,
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    expect(
      (
        await openSessionMenuItem('Legacy primary shared', 'Archive')
      ).getAttribute('aria-disabled'),
    ).toBe('true');
    await selectSessionMenuItem('Secondary shared', 'Archive');
    await act(async () => {
      await archiveSessionsData.mock.results.at(-1)?.value;
      await Promise.resolve();
    });

    expect(archiveSessionsData).toHaveBeenCalledWith(['shared-session']);
    expect(onError).not.toHaveBeenCalled();
    expect(active.reload).not.toHaveBeenCalled();
    expect(archived.reload).not.toHaveBeenCalled();
  });

  // 【補足】同じ ID のセッションが複数ワークスペースにあっても、アーカイブ処理中（busy）表示はそのワークスペースだけに付くこと。
  it('keeps equal-id archive busy state scoped to its workspace', async () => {
    let finishArchive!: (result: {
      archived: string[];
      alreadyArchived: string[];
      notFound: string[];
      errors: [];
    }) => void;
    archiveSessionsData.mockReturnValue(
      new Promise((resolve) => {
        finishArchive = resolve;
      }),
    );
    active.sessions.push({
      sessionId: 'shared-pending',
      workspaceCwd: '/tmp/project',
      displayName: 'Primary pending',
    });
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'shared-pending',
              workspaceCwd: cwd,
              displayName: 'Secondary pending',
            },
          ]
        : [],
    );

    renderSidebar({
      sessionActions: { inlineItems: ['pin'] },
    });
    await ensureWorkspaceExpanded('project');
    await expandWorkspace('other');
    await selectSessionMenuItem('Secondary pending', 'Archive');

    expect(
      (await openSessionMenuItem('Secondary pending', 'Archive')).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
    expect(
      (await openSessionMenuItem('Primary pending', 'Archive')).hasAttribute(
        'data-disabled',
      ),
    ).toBe(false);

    await act(async () => {
      finishArchive({
        archived: ['shared-pending'],
        alreadyArchived: [],
        notFound: [],
        errors: [],
      });
      await archiveSessionsData.mock.results.at(-1)?.value;
    });
  });
});

// 【補足】フッターの Goals ボタン（ゴール一覧画面を開く）の検証。
describe('WebShellSidebar goals entry', () => {
  it('renders the Goals footer button and invokes onOpenGoals', () => {
    const onOpenGoals = vi.fn();
    renderSidebar({ onOpenGoals });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Goals"]',
    );
    expect(button).not.toBeNull();
    click(button!);
    expect(onOpenGoals).toHaveBeenCalledTimes(1);
  });
});

// 【補足】フッターの Workflows ボタンの表示条件。セッション文脈（draft / standalone / live / workspace / legacy）に
// よって、プロジェクト側の capability とセッション側の supportedCommands のどちらを見るかが変わる。
describe('WebShellSidebar workflows entry', () => {
  // 【補足】draft/standalone/live ではプロジェクトの workflowsEnabled を使ってボタンを出し、
  // workspace/legacy ではセッション側（ここでは false）を優先してボタンを隠すこと。
  it.each(['draft', 'standalone', 'live', 'workspace', 'legacy'] as const)(
    'uses the project or session Workflows capability for %s',
    (context) => {
      const onOpenWorkflows = vi.fn();
      workspace.capabilities = {
        ...capabilities,
        workspaces: capabilities.workspaces.map((entry) =>
          entry.primary ? { ...entry, workflowsEnabled: true } : entry,
        ),
      };
      connection.capabilities = workspace.capabilities;
      connection.supportedCommands = { workflowsEnabled: false };
      if (context !== 'draft') {
        connection.sessionId = `${context}-session`;
        if (context !== 'legacy') {
          connection.sessionContext =
            context === 'workspace'
              ? { kind: 'workspace', cwd: '/tmp/project' }
              : { kind: context };
        }
        if (context === 'standalone' || context === 'live') {
          connection.workspaceCwd = '';
        }
      }
      renderSidebar({ onOpenWorkflows });
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Workflows"]',
      );
      if (context === 'workspace' || context === 'legacy') {
        expect(button).toBeNull();
        return;
      }
      expect(button).not.toBeNull();
      click(button!);
      expect(onOpenWorkflows).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】既定（どこも有効化していない）ではボタンを出さないこと。
  it('hides workflows when the current session has not enabled them', () => {
    renderSidebar();

    expect(
      container.querySelector('button[aria-label="Workflows"]'),
    ).toBeNull();
  });
});

// 【補足】primary ワークスペース見出しの表示の検証。
describe('WebShellSidebar primary workspace header', () => {
  // 【補足】冗長な「Primary」バッジを付けないこと（回帰防止）。
  it('does not tag the primary workspace with a redundant "Primary" badge', () => {
    // Multi-workspace sidebar: the primary section used to append a "Primary"
    // badge to its header. The workspace selector's checkmark already conveys
    // the default target, so the badge was dropped. Assert it is gone while the
    // primary workspace ('/tmp/project') still renders by its folder name — so
    // a regression re-adding the badge would flip this red.
    //
    // 日本語
    // 複数ワークスペースのサイドバーでは、以前 primary セクションの見出しに「Primary」バッジが
    // 付いていた。ワークスペース選択のチェックマークが既定の対象を示しているので、バッジは廃止された。
    // バッジが無いことと、primary（'/tmp/project'）がフォルダ名で表示され続けることを確認する。
    // バッジを再追加する回帰が起きればこのテストが失敗する。
    renderSidebar();
    const primaryBadges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent === 'Primary',
    );
    expect(primaryBadges).toHaveLength(0);
    expect(container.textContent).toContain('project');
  });
});

// 【補足】Tasks / Channels のセッションソース切り替えタブの検証。どちらのソースを見ているかで
// 一覧取得クエリ（sourceType）、ポーリング間隔、チャネル別グループ表示、展開状態の初期化が変わる。
describe('WebShellSidebar session source switch', () => {
  // 【補足】切り替えタブを隠しても、すべてのカタログが Tasks に限定されたまま取得されること。
  it('can hide the switch while keeping every catalog scoped to tasks', async () => {
    renderSidebar({ showSessionSourceSwitch: false });

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(
      useSessions.mock.calls.every(
        ([options]) => options?.sourceType === 'default',
      ),
    ).toBe(true);

    await expandWorkspace('other');
    expect(listWorkspaceSessions).toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.every(
        ([options]) => options?.sourceType === 'default',
      ),
    ).toBe(true);
  });

  // 【補足】実行中にタブが隠されたら、Tasks ソースへ戻ること。
  it('returns to task sessions when the switch is hidden at runtime', async () => {
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'channel-session',
        displayName: 'Channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel'
          ? { ...active, sessions: channelSessions }
          : { ...active, sessions: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');
    expect(container.textContent).toContain('Channel session');

    renderSidebar({ showSessionSourceSwitch: false });

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(container.textContent).toContain('Task session');
    expect(container.textContent).not.toContain('Channel session');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('default');

    renderSidebar();
    const tasksTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((button) => button.textContent?.trim() === 'Tasks');
    expect(tasksTab?.getAttribute('data-state')).toBe('active');
  });

  // 【補足】実行中にタブが隠されても、チャネル側の完了（未読）状態を保持すること。
  it('preserves channel completion state when hidden at runtime', async () => {
    const channelSession: DaemonSessionSummary = {
      sessionId: 'channel-session',
      displayName: 'Channel session',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      hasActivePrompt: true,
    };
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    let channelResult = {
      ...active,
      sessions: [channelSession],
      loading: false,
    };
    const taskResult = {
      ...active,
      sessions: [taskSession],
      loading: false,
    };
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel' ? channelResult : taskResult;
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = { ...channelResult, loading: false };
    renderSidebar();
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = {
      ...channelResult,
      sessions: [{ ...channelSession, hasActivePrompt: false }],
      loading: false,
    };
    renderSidebar();

    const findChannelStatusDot = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="button"]'))
        .find((candidate) => candidate.textContent?.includes('Channel session'))
        ?.querySelector('[class*="sessionStatusDot"]');
    expect(findChannelStatusDot()).not.toBeNull();

    renderSidebar({ showSessionSourceSwitch: false });
    expect(container.textContent).toContain('Task session');
    renderSidebar();
    await switchSessionSource('Channels');

    expect(findChannelStatusDot()).not.toBeNull();
  });

  // 【補足】非アクティブなソースの primary セッションを描画しないこと。
  it('never renders primary sessions from the inactive source', async () => {
    active.sessions.push(
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
      {
        sessionId: 'channel-session',
        displayName: 'Channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('Task session');
    expect(container.textContent).not.toContain('Channel session');

    await switchSessionSource('Channels');

    expect(container.textContent).not.toContain('Task session');
    expect(container.textContent).toContain('Channel session');
  });

  // 【補足】スケジュール実行（scheduled task）の実行結果セッションを、タスク名とソースアイコンの下にまとめること。
  it('groups scheduled-task runs under the task title and source icon', async () => {
    const scheduledRun: DaemonSessionSummary = {
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    };
    active.sessions.push(scheduledRun, {
      ...scheduledRun,
      sessionId: 'scheduled-run-2',
      displayName: 'Hourly review · 08-31 08:30',
    });
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const group = container.querySelector(
      'section[aria-label="Hourly review"]',
    );
    expect(group).not.toBeNull();
    expect(
      group?.querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(
      group?.querySelectorAll('[data-web-shell-session-title]'),
    ).toHaveLength(2);
    expect(
      Array.from(
        container.querySelectorAll('[data-web-shell-session-title]'),
      ).filter((candidate) =>
        candidate.textContent?.startsWith('Hourly review ·'),
      ),
    ).toHaveLength(2);

    const title = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find(
      (candidate) => candidate.textContent === 'Hourly review · 08-31 09:30',
    );
    const row = title?.closest('[role="button"]');
    expect(row).toBeTruthy();
    const sourceIcon = row?.querySelector(
      '[data-web-shell-scheduled-task-session]',
    );
    expect(sourceIcon).toBeTruthy();
    expect(sourceIcon?.getAttribute('title')).toBeNull();
    expect(sourceIcon?.querySelector('svg')?.getAttribute('aria-label')).toBe(
      'Scheduled Tasks',
    );
    expect(sourceIcon?.closest('[class*="sessionMetaSlot"]')).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionStatusSlot"]')).toBeNull();
    expect(row?.textContent).not.toContain('🧵');
    expect(row?.textContent).not.toContain('⏰');

    active.sessions = [{ ...scheduledRun, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    const runningRow = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    )
      .find(
        (candidate) => candidate.textContent === 'Hourly review · 08-31 09:30',
      )
      ?.closest('[role="button"]');
    expect(
      runningRow?.querySelector('[data-web-shell-scheduled-task-session]'),
    ).toBeTruthy();
    expect(
      runningRow?.querySelector('[data-web-shell-session-running]'),
    ).toBeTruthy();

    active.sessions = [{ ...scheduledRun, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());

    const completedRow = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    )
      .find(
        (candidate) => candidate.textContent === 'Hourly review · 08-31 09:30',
      )
      ?.closest('[role="button"]');
    expect(
      completedRow?.querySelector('[data-web-shell-scheduled-task-session]'),
    ).toBeTruthy();
    expect(
      completedRow?.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeTruthy();
  });

  // 【補足】active work / unknown の各状態表示があっても、スケジュールタスクのマーカーが残ること。
  it.each([
    {
      label: 'active work',
      activeWorkState: 'active' as const,
      selector: '[data-web-shell-session-active-work]',
    },
    {
      label: 'unknown activity',
      activeWorkState: 'unknown' as const,
      selector: '[aria-label="Background activity unknown"]',
    },
  ])('keeps the scheduled-task marker with $label status', async (scenario) => {
    active.sessions.push({
      sessionId: `scheduled-${scenario.activeWorkState}`,
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      activeWorkState: scenario.activeWorkState,
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const row = container
      .querySelector('[data-web-shell-session-title]')
      ?.closest('[role="button"]');
    expect(
      row?.querySelector('[data-web-shell-scheduled-task-session]'),
    ).toBeTruthy();
    expect(Boolean(row?.querySelector(scenario.selector))).toBe(
      scenario.activeWorkState === 'active',
    );
    if (scenario.activeWorkState === 'active') {
      expect(
        row
          ?.querySelector(scenario.selector)
          ?.classList.contains(sidebarStyles.sessionStatusDotRunning),
      ).toBe(true);
    }
  });

  // 【補足】色でグループ化された実行結果でも、スケジュールタスクのマーカーが残ること。
  it('keeps the scheduled-task marker when a run is grouped by color', async () => {
    const organizedCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organizedCapabilities;
    workspace.capabilities = organizedCapabilities;
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      color: 'blue',
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const colorGroup = container.querySelector('section[aria-label="Blue"]');
    const row = colorGroup
      ?.querySelector('[data-web-shell-session-title]')
      ?.closest('[role="button"]');
    expect(row).toBeTruthy();
    const sourceIcon = row?.querySelector(
      '[data-web-shell-scheduled-task-session]',
    );
    expect(sourceIcon).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionMetaSlot"]')).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionStatusSlot"]')).toBeNull();
  });

  // 【補足】アーカイブ行のメタ情報欄にもスケジュールタスクのマーカーを表示すること。
  it('keeps the scheduled-task marker in the archived row meta slot', async () => {
    archived.sessions.push({
      sessionId: 'archived-scheduled-run',
      displayName: 'Archived hourly review',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      isArchived: true,
    });

    renderSidebar();
    await openArchiveSettings();

    const title = Array.from(
      container.querySelectorAll('[data-web-shell-session-title]'),
    ).find((candidate) => candidate.textContent === 'Archived hourly review');
    const sourceIcon = title
      ?.closest('[class*="sessionRow"]')
      ?.querySelector('[data-web-shell-scheduled-task-session]');
    expect(sourceIcon).toBeTruthy();
    expect(sourceIcon?.closest('[class*="archivedCardMeta"]')).toBeTruthy();
    expect(sourceIcon?.closest('[class*="sessionStatusSlot"]')).toBeNull();
  });

  // 【補足】Tasks ソース表示中も、チャネル側セッションの完了状態（ステータスドット）を保持すること。
  it('preserves channel completion state while the tasks source is active', async () => {
    const channelSession: DaemonSessionSummary = {
      sessionId: 'channel-session',
      displayName: 'Channel session',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      hasActivePrompt: true,
    };
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    let channelResult = {
      ...active,
      sessions: [channelSession],
      loading: false,
    };
    let taskResult = {
      ...active,
      sessions: [taskSession],
      loading: false,
    };
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') return archived;
        return options?.sourceType === 'channel' ? channelResult : taskResult;
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = { ...channelResult, loading: false };
    renderSidebar();
    await switchSessionSource('Tasks');

    channelResult = {
      ...channelResult,
      sessions: [taskSession],
      loading: false,
    };
    await switchSessionSource('Channels');
    channelResult = { ...channelResult, loading: true };
    renderSidebar();
    channelResult = {
      ...channelResult,
      sessions: [{ ...channelSession, hasActivePrompt: false }],
      loading: false,
    };
    renderSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Channel session'));
    expect(row).toBeDefined();
    expect(row!.querySelector('[class*="sessionStatusDot"]')).not.toBeNull();

    // A Tasks-source reconcile while the channel marker exists must not wipe
    // it: the marker belongs to the inactive source and must survive.
    // 【訳】チャネル側のマーカーがある状態で Tasks ソースの再同期が起きても消してはならない。
    // そのマーカーは非アクティブなソースのものなので残り続けるべき。
    await switchSessionSource('Tasks');
    taskResult = {
      ...taskResult,
      sessions: [
        taskSession,
        {
          sessionId: 'second-task-session',
          displayName: 'Second task session',
          workspaceCwd: '/tmp/project',
          sourceType: 'default',
        },
      ],
    };
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    await switchSessionSource('Channels');
    channelResult = { ...channelResult, sessions: [...channelResult.sessions] };
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const restoredRow = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((candidate) => candidate.textContent?.includes('Channel session'));
    expect(restoredRow).toBeDefined();
    expect(
      restoredRow!.querySelector('[class*="sessionStatusDot"]'),
    ).not.toBeNull();
  });

  // 【補足】ソース切り替えがアーカイブ一覧にも適用されること。
  it('applies the source switch to the archived list', async () => {
    archived.sessions.push(
      {
        sessionId: 'archived-task-session',
        displayName: 'Archived task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        isArchived: true,
      },
      {
        sessionId: 'archived-channel-session',
        displayName: 'Archived channel session',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        isArchived: true,
      },
    );
    renderSidebar({
      layout: 'rail',
      activePage: 'settings',
      primaryNav: { items: ['channels'] },
    });
    expect(container.querySelector('[class*="railLayout"]')).not.toBeNull();
    await openArchiveSettings();
    const filterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
    expect(filterTrigger).not.toBeNull();

    // Default "All conversations" includes both tasks and channels.
    // 【訳】既定の「All conversations」はタスクとチャネルの両方を含む。
    expect(container.textContent).toContain('Archived task session');
    expect(container.textContent).toContain('Archived channel session');

    const pickArchiveFilterOption = async (label: string) => {
      await act(async () => {
        click(filterTrigger, true);
        await Promise.resolve();
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((candidate) => candidate.textContent?.trim() === label)!;
      expect(item).toBeDefined();
      await act(async () => {
        click(item, true);
        await Promise.resolve();
      });
    };

    await pickArchiveFilterOption('Tasks');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState === 'archived',
      )?.[0]?.sourceType,
    ).toBe('default');
    expect(container.textContent).toContain('Archived task session');
    expect(container.textContent).not.toContain('Archived channel session');

    await pickArchiveFilterOption('Channels');

    // Both halves of the archived application: the request carries the
    // channel sourceType, and the client-side dedupe filter keeps archived
    // task sessions out of the Channels option.
    // 【訳】アーカイブ一覧への適用の両面を確認する: リクエストにチャネルの sourceType が付くことと、
    // クライアント側の重複排除フィルタがアーカイブ済みタスクを Channels 選択から除外すること。
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState === 'archived',
      )?.[0]?.sourceType,
    ).toBe('channel');
    expect(container.textContent).toContain('Archived channel session');
    expect(container.textContent).not.toContain('Archived task session');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) => options?.archiveState !== 'archived',
      )?.[0]?.sourceType,
    ).toBe('default');
  });

  // 【補足】Tasks から Channels への切り替えで、primary とワークスペース修飾付き一覧の両方のクエリが切り替わること。
  it('switches primary and workspace-qualified lists from tasks to channels', async () => {
    renderSidebar();

    const sourceTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const tasksTab = sourceTabs.find(
      (button) => button.textContent?.trim() === 'Tasks',
    );
    const channelsTab = sourceTabs.find(
      (button) => button.textContent?.trim() === 'Channels',
    );
    expect(tasksTab?.getAttribute('data-state')).toBe('active');
    expect(channelsTab).toBeDefined();
    expect(
      useSessions.mock.calls.find(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('default');

    await switchSessionSource('Channels');

    expect(channelsTab?.getAttribute('data-state')).toBe('active');
    expect(
      useSessions.mock.calls.findLast(
        ([options]) =>
          options?.archiveState === 'active' && options.group !== 'pinned',
      )?.[0]?.sourceType,
    ).toBe('channel');

    await expandWorkspace('other');
    expect(
      listWorkspaceSessions.mock.calls.some(
        ([options]) => options?.sourceType === 'channel',
      ),
    ).toBe(true);
  });

  // 【補足】チャネル機能が無いときはタブを隠し、従来のセッション取得を（sourceType で）絞り込まないこと。
  it('hides the switch and keeps legacy session requests unfiltered', async () => {
    connection.capabilities = {
      ...capabilities,
      features: capabilities.features.filter(
        (feature) => feature !== 'session_source_metadata',
      ),
    };
    renderSidebar();

    expect(container.querySelector('[aria-label="Session source"]')).toBeNull();
    expect(
      useSessions.mock.calls.every(
        ([options]) => options?.sourceType === undefined,
      ),
    ).toBe(true);
    await expandWorkspace('other');
    expect(listWorkspaceSessions).toHaveBeenCalled();
    expect(
      listWorkspaceSessions.mock.calls.every(
        ([options]) => options?.sourceType === undefined,
      ),
    ).toBe(true);
  });

  // 【補足】Channels 表示中は、外部から届くチャネルメッセージを拾うため 2 秒間隔のアクティブポーリングに
  // 切り替え、Tasks に戻ったらそのタイマー（setInterval）を解除すること。
  it('polls channel sessions on the active-session interval', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    expect(useSessionCatalogPollingSpy).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      2_000,
    );
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 2_000),
    ).toBe(false);
    const channelsTab = await switchSessionSource('Channels');
    expect(channelsTab?.getAttribute('data-state')).toBe('active');
    // The channel source moves the primary session catalog onto the active
    // polling interval through the catalog store...
    // 【訳】チャネルソースでは、カタログストアを通じて primary のセッションカタログが
    // アクティブなポーリング間隔に移る……
    expect(useSessionCatalogPollingSpy).toHaveBeenCalledWith(
      workspace.client,
      expect.anything(),
      2_000,
    );
    // ...and the channel catalog rides its own interval at the same cadence.
    // 【訳】……そしてチャネルカタログも同じ間隔の独自タイマーで再取得される。
    const activePoll = setIntervalSpy.mock.calls.findLast(
      ([, timeout]) => timeout === 2_000,
    );
    expect(activePoll).toBeDefined();
    const activePollIndex = setIntervalSpy.mock.calls
      .map(([, timeout]) => timeout)
      .lastIndexOf(2_000);
    const activePollId = setIntervalSpy.mock.results[activePollIndex]?.value;
    channelState.reload.mockClear();

    await act(async () => {
      const callback = activePoll![0];
      expect(callback).toBeTypeOf('function');
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });

    expect(channelState.reload).toHaveBeenCalledOnce();

    // Leaving the Channels tab tears the interval down; otherwise the sidebar
    // keeps reloading the channel catalog while the Tasks tab is active.
    // 【訳】Channels タブを離れるとタイマーを破棄する。そうしないと Tasks タブ表示中も
    // チャネルカタログを再読み込みし続けてしまう。
    channelState.reload.mockClear();
    await switchSessionSource('Tasks');
    expect(clearIntervalSpy).toHaveBeenCalledWith(activePollId);
  });

  // 【補足】チャネル取得がエラー中は、ポーリング間隔を落とす（バックオフ）こと。
  it('backs off the channel catalog poll while the channels hook errors', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    channelState.error = new Error('channels endpoint down');
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    // A persistently failing channels endpoint must not be re-requested on
    // the 2s active cadence; the poll downshifts like the sibling pollers.
    // 【訳】失敗し続けるチャネルエンドポイントを 2 秒間隔で叩き続けてはならない。
    // 兄弟のポーラーと同様に、間隔を下げる（ここでは 30 秒）。
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 2_000),
    ).toBe(false);
    expect(
      setIntervalSpy.mock.calls.some(([, timeout]) => timeout === 30_000),
    ).toBe(true);
  });

  // 【補足】チャネルのメタデータが取れない場合は、プラットフォーム別に分けずフラットな一覧にすること。
  it('keeps a flat channel list when channel metadata is unavailable', async () => {
    active.sessions.push({
      sessionId: 'legacy-channel-session',
      displayName: 'Legacy channel',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'legacy-bot',
    });
    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: false,
      enabled: false,
    });
    expect(container.textContent).toContain('Legacy channel');
    expect(
      container.querySelector(`section.${sidebarStyles.sessionGroupSection}`),
    ).toBeNull();
  });

  // 【補足】チャネルセッションをプラットフォーム種別（DingTalk/Feishu 等）でグループ化し、各グループを開閉できること。
  it('groups channel sessions by platform type and toggles each group', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    channelState.catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
      {
        type: 'feishu',
        displayName: 'Feishu',
        manageable: true,
        fields: [],
      },
    ];
    channelState.channels = {
      'ding-one': {
        name: 'ding-one',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
      'ding-two': {
        name: 'ding-two',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
      feishu: {
        name: 'feishu',
        config: { type: 'feishu' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
    };
    channelState.data = {
      catalog: channelState.catalog,
      snapshot: { revision: '1', instances: channelState.channels },
    };
    active.sessions.push(
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
      {
        sessionId: 'feishu-session',
        displayName: 'Feishu one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'feishu',
      },
      {
        sessionId: 'ding-two-session',
        displayName: 'DingTalk two',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-two',
        isPinned: true,
      },
      {
        sessionId: 'legacy-channel-session',
        displayName: 'Legacy channel',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await switchSessionSource('Channels');

    expect(useChannels).toHaveBeenLastCalledWith({
      autoLoad: true,
      enabled: true,
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    expect(dingTalkGroup?.textContent).toContain('DingTalk two');
    expect(dingTalkGroup?.textContent).not.toContain('Feishu one');
    expect(
      container.querySelector('section[aria-label="Feishu"]')?.textContent,
    ).toContain('Feishu one');
    expect(
      container.querySelector('section[aria-label="Other channels"]')
        ?.textContent,
    ).toContain('Legacy channel');

    const toggle = dingTalkGroup?.querySelector<HTMLButtonElement>(
      'button[aria-expanded="true"]',
    );
    await act(async () => click(toggle!));
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(dingTalkGroup?.textContent).not.toContain('DingTalk one');
    await act(async () => click(toggle!));
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(dingTalkGroup?.textContent).toContain('DingTalk one');
  });

  // 【補足】organization 有効時、初めて Channels を開いたときはチャネルのセクションが展開状態で始まること。
  // 【補足】ここでの「latch（ラッチ）」は「最初のカタログ確定を初期状態として扱う」ための一度きりのフラグ。
  // 初期状態のセクションは展開表示し、途中で増えたセクションとは区別して折りたたみ状態を保存しない。
  it('starts channel sections expanded on the first Channels visit with organization enabled', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'channel_management',
        'session_organization',
      ],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [],
      colorOptions: [],
    });
    channelState.catalog = [
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ];
    channelState.channels = {
      'ding-one': {
        name: 'ding-one',
        config: { type: 'dingtalk' },
        secrets: {},
        startsWithServe: false,
        runtime: { state: 'connected' },
      },
    };
    channelState.data = {
      catalog: channelState.catalog,
      snapshot: { revision: '1', instances: channelState.channels },
    };
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    // Serve a distinct settled page per source (distinct identities), as the
    // real resource does when the source-switch refetch resolves.
    // 【訳】ソースごとに別々の確定済みページ（別の参照）を返す。ソース切り替え時の再取得が
    // 完了したときの本物のリソースと同じ振る舞い。
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    // Settle the groups catalog so the Tasks source consumes its own
    // first-sync latch before the Channels visit.
    // 【訳】グループカタログを確定させ、Channels を開く前に Tasks ソースが自分の
    // 初回同期ラッチを消費するようにする。
    await act(async () => {
      await workspaceActions.listSessionGroups.mock.results.at(-1)?.value;
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Task session');

    await switchSessionSource('Channels');

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    // The first Channels visit consumes the channel-source latch without
    // treating the platform sections as brand-new mid-session additions.
    // 【訳】最初の Channels 表示でチャネルソースのラッチを消費し、プラットフォーム別セクションを
    // 「セッション途中で新規追加されたもの」とは扱わない（＝展開状態のまま）。
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  // 【補足】チャネルカタログがセッションページより先に確定しても、チャネルセクションが展開状態を保つこと。
  it('keeps channel sections expanded when the catalog settles before the sessions page', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    let channelPage: DaemonSessionSummary[] | undefined = undefined;
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          // The new source's catalog entry starts unsettled: no page until
          // its fetch resolves, while the channel catalog is already loaded.
          // 【訳】新しいソースのカタログ項目は未確定から始まる。取得が完了するまでページは無いが、
          // チャネルカタログはすでに読み込まれている。
          return {
            ...active,
            sessions: channelPage ?? [],
            data: channelPage,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    await switchSessionSource('Channels');

    // The channel catalog settled before the channel sessions page; no
    // section may be registered or persisted yet.
    // 【訳】チャネルカタログがチャネルセッションのページより先に確定した。
    // この時点ではどのセクションも登録・保存されてはならない。
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');

    channelPage = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(dingTalkGroup!.textContent).toContain('DingTalk one');
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  // 【補足】空のまま確定した後に最初のチャネルセクションが届いても、展開状態で始まること。
  it('starts the first channel section expanded when it arrives after an empty settle', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    let channelSessions: DaemonSessionSummary[] = [];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    await switchSessionSource('Channels');

    // The first Channels visit settles a defined empty catalog; the latch
    // must stay set because channel sessions are externally driven.
    // 【訳】最初の Channels 表示で空のカタログが確定する。チャネルセッションは外部要因で増えるので、
    // ラッチはセットされたままでなければならない。
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();

    // The first incoming message creates the first channel session while the
    // tab is open (the 2s poll picks it up).
    // 【訳】最初の受信メッセージで、タブ表示中に最初のチャネルセッションが作られる
    // （2 秒間隔のポーリングがそれを拾う）。
    channelSessions = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const dingTalkGroup = container.querySelector<HTMLElement>(
      'section[aria-label="DingTalk"]',
    );
    expect(dingTalkGroup).not.toBeNull();
    expect(
      dingTalkGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  // 【補足】検索ダイアログで検索した後でも、最初のチャネルカタログはフィルタ無しで取得すること。
  it('keeps the first channel catalog unfiltered after a dialog search', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
      {
        sessionId: 'feishu-one-session',
        displayName: 'Feishu one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'feishu-one',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: taskSessions, data: taskSessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    expect(container.textContent).toContain('Task session');

    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'ding');
      await Promise.resolve();
    });
    await act(async () => {
      click(
        document.querySelector<HTMLButtonElement>(
          '[role="dialog"] button[aria-label="close"]',
        )!,
      );
      await Promise.resolve();
    });
    await switchSessionSource('Channels');

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('DingTalk');

    const feishuGroup = container.querySelector<HTMLElement>(
      'section[aria-label="Feishu"]',
    );
    expect(feishuGroup).not.toBeNull();
    expect(
      feishuGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });
  // 【補足】切り替え直後にまだ残っている前ソースのページで、チャネルセクションの初期化をしないこと。
  it('does not reconcile channel sections against the previous source page', async () => {
    enableChannelOrganization();
    setChannelCatalog();
    const taskSession: DaemonSessionSummary = {
      sessionId: 'task-session',
      displayName: 'Task session',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    };
    const dingSession: DaemonSessionSummary = {
      sessionId: 'ding-one-session',
      displayName: 'DingTalk one',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'ding-one',
    };
    const feishuSession: DaemonSessionSummary = {
      sessionId: 'feishu-one-session',
      displayName: 'Feishu one',
      workspaceCwd: '/tmp/project',
      sourceType: 'channel',
      sourceId: 'feishu-one',
    };
    // The source switch retains the previous page (identity unchanged) until
    // the channel fetch settles, and that page still carries a channel row.
    // 【訳】ソース切り替えでは、チャネルの取得が確定するまで前のページ（同一参照）が保持され、
    // そのページにもチャネル行が含まれている。
    const retainedPage = [taskSession, dingSession];
    let channelPage: DaemonSessionSummary[] | undefined = undefined;
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return channelPage
            ? { ...active, sessions: channelPage, data: channelPage }
            : { ...active, sessions: retainedPage, data: retainedPage };
        }
        return { ...active, sessions: retainedPage, data: retainedPage };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    await settleGroupsCatalog();
    expect(container.textContent).toContain('Task session');

    await switchSessionSource('Channels');

    // The settled page still belongs to the tasks source, so its DingTalk
    // section must not consume the channel initial-catalog latch.
    // 【訳】確定済みページはまだ tasks ソースのものなので、その DingTalk セクションで
    // チャネルの初期カタログ用ラッチを消費してはならない。
    expect(container.querySelector('section[aria-label="Feishu"]')).toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');

    channelPage = [dingSession, feishuSession];
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    // Both sections register against the true channel-source page: expanded,
    // and not persisted as mid-session auto-collapses.
    // 【訳】両セクションとも本当のチャネルソースのページに対して登録される: 展開状態で、
    // 途中での自動折りたたみとして保存されない。
    for (const label of ['DingTalk', 'Feishu']) {
      const group = container.querySelector<HTMLElement>(
        `section[aria-label="${label}"]`,
      );
      expect(group).not.toBeNull();
      expect(
        group!.querySelector('button[aria-expanded="true"]'),
      ).not.toBeNull();
    }
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('channel-type:');
  });

  // 【補足】スケジュールタスクの確定後に organization 機能が有効になっても、手動グループを「初期」として登録すること。
  it('registers manual groups as initial when organization lands after a scheduled-task settle', async () => {
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    // Organization is disabled, so the flat settle carries only the
    // scheduled-task section. Nothing may be persisted as collapsed yet.
    // 【訳】organization が無効なので、フラットな確定結果にはスケジュールタスクのセクションしかない。
    // この時点では何も折りたたみ状態として保存されてはならない。
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('scheduled-task:');

    // The session_organization capability lands mid-session and the groups
    // catalog settles with a manual group.
    // 【訳】session_organization 機能がセッション途中で有効になり、
    // グループカタログが手動グループ付きで確定する。
    const organized = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    connection.capabilities = organized;
    workspace.capabilities = organized;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'manual-group', name: 'Manual group', color: 'blue' }],
      colorOptions: ['blue'],
    });
    renderSidebar();
    await settleGroupsCatalog();

    const manualGroup = container.querySelector(
      'section[aria-label="Manual group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(
      manualGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('group:');
    // The organized settle keeps the scheduled-task section too: ungrouped
    // runs still form their task section while organization is enabled.
    // 【訳】organization 有効後の確定でもスケジュールタスクのセクションは残る。
    // グループに属さない実行結果は、organization 有効時もタスク別セクションを作る。
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();
  });

  // 【補足】Channels タブ選択中に organization が有効になった場合も、手動グループを「初期」として登録すること。
  it('registers manual groups as initial when organization lands while the channel source is selected', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    setChannelCatalog();
    active.sessions.push({
      sessionId: 'scheduled-run',
      displayName: 'Hourly review · 08-31 09:30',
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    });
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return {
          ...active,
          sessions: active.sessions,
          data: active.sessions,
        };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    // Organization is disabled, so the Tasks settle carries only the
    // scheduled-task section and consumes the Tasks latch.
    // 【訳】organization が無効なので、Tasks の確定結果はスケジュールタスクのセクションだけで、
    // Tasks 用ラッチを消費する。
    expect(
      container.querySelector('section[aria-label="Hourly review"]'),
    ).not.toBeNull();

    // Consume the Channels latch too while the capability is still out.
    // 【訳】機能がまだ無いうちに Channels 用ラッチも消費しておく。
    await switchSessionSource('Channels');
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).not.toBeNull();

    // The session_organization capability lands while the Channels tab is
    // selected; the groups catalog settles only after the switch back.
    // 【訳】Channels タブ選択中に session_organization 機能が有効になり、
    // グループカタログは Tasks に戻った後で初めて確定する。
    const organized = {
      ...channelCapabilities,
      features: [...channelCapabilities.features, 'session_organization'],
    };
    connection.capabilities = organized;
    workspace.capabilities = organized;
    workspaceActions.listSessionGroups.mockResolvedValue({
      groups: [{ id: 'manual-group', name: 'Manual group', color: 'blue' }],
      colorOptions: ['blue'],
    });
    renderSidebar();
    await switchSessionSource('Tasks');
    await settleGroupsCatalog();

    const manualGroup = container.querySelector(
      'section[aria-label="Manual group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(
      manualGroup!.querySelector('button[aria-expanded="true"]'),
    ).not.toBeNull();
    expect(
      window.localStorage.getItem(COLLAPSED_SESSION_SECTIONS_STORAGE_KEY) ?? '',
    ).not.toContain('group:');
  });
});

// 【補足】セッション一覧のプレビュー件数制限（最初は 5 件、「もっと見る」で 10 件ずつ）と、
// 読み込み中/空/失敗時の通知表示を検証する。バックグラウンド再取得中に一覧がちらつかないことが要点。
describe('WebShellSidebar session list notices', () => {
  // 【補足】フラットな一覧は、展開するまで先頭 5 件だけを表示すること。
  it('limits the flat session preview to five until it is expanded', async () => {
    active.sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');

    const showMore = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Show 1 more');
    expect(showMore).toBeDefined();
    act(() => click(showMore!));
    expect(container.textContent).toContain('Preview session 6');
  });

  // 【補足】展開操作のたびに 10 件ずつ表示件数が増えること。
  it('expands the flat session preview ten sessions at a time', async () => {
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');
    expect(container.textContent).not.toContain('Preview session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 16');
    expect(expandButton()).toBeUndefined();
  });

  // 【補足】既に表示中の行を rename しても、展開済みの表示上限が変わらないこと。
  it('keeps the expanded bound when renaming an already-visible row', async () => {
    active.sessions = Array.from({ length: 30 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    act(() => click(expandButton()!));
    expect(sessionRows()).toHaveLength(15);

    await act(async () => {
      click(inlineSessionAction('Preview session 8', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // Row 8 is already visible within the 15-row bound; renaming it must not
    // mount the whole 30-session catalog.
    // 【訳】8 行目は 15 行の上限内ですでに表示されているので、rename によって
    // 30 セッションのカタログ全体をマウントしてはならない。
    expect(sessionRows()).toHaveLength(15);
    expect(expandButton()).toBeDefined();
    expect(container.textContent).not.toContain('Preview session 16');
  });

  // 【補足】ツリー表示（親子セッション）の表示中の行を rename しても、表示上限が変わらないこと。
  it('keeps the expanded bound when renaming a visible tree row', async () => {
    // A collapsed parent carrying 100 children sits ahead of 100 roots: 201
    // raw sessions render as 101 rows. The 15th rendered row (Root 13) has raw
    // index 114, so a raw-catalog bound would mount the whole tree on rename.
    // 【訳】100 個の子を持つ折りたたまれた親が、100 個のルートの前にある: 生のセッション 201 件が
    // 101 行として描画される。描画上 15 行目（Root 13）の生インデックスは 114 なので、
    // 生カタログ基準で上限を計算すると rename 時にツリー全体をマウントしてしまう。
    active.sessions = [
      {
        sessionId: 'p',
        displayName: 'Collapsed parent',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-02-01T00:00:00.000Z',
      },
      ...Array.from({ length: 100 }, (_, index) => ({
        sessionId: `c-${index}`,
        displayName: `Child ${index}`,
        parentSessionId: 'p',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-01-15T00:00:00.000Z',
      })),
      ...Array.from({ length: 100 }, (_, index) => ({
        sessionId: `s-${index}`,
        displayName: `Root ${index}`,
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
        updatedAt: '2026-01-10T00:00:00.000Z',
      })),
    ];
    active.data = active.sessions;
    vi.spyOn(HTMLInputElement.prototype, 'focus').mockImplementation(() => {});

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    const sessionRows = () =>
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(sessionRows()).toHaveLength(5);
    act(() => click(expandButton()!));
    expect(sessionRows()).toHaveLength(15);

    await act(async () => {
      click(inlineSessionAction('Root 13', 'Rename')!);
      await Promise.resolve();
    });

    expect(container.querySelector('input')).not.toBeNull();
    // Root 13 is the 15th rendered row; renaming it must keep the 15-row bound
    // instead of mounting all 101 tree rows.
    // 【訳】Root 13 は描画上 15 行目。rename しても 101 行全部ではなく 15 行の上限を保つこと。
    expect(sessionRows()).toHaveLength(15);
    expect(expandButton()).toBeDefined();
  });

  // 【補足】ワークスペースを折りたたんで再展開したら、プレビュー件数を初期値に戻すこと。
  it('resets the flat preview when the workspace collapses and re-expands', async () => {
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');

    const header = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('project'))!;
    await act(async () => {
      click(header);
      await Promise.resolve();
    });
    await act(async () => {
      click(header);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  // 【補足】セッションソース（Tasks/Channels）を切り替えたら、プレビュー件数を初期値に戻すこと。
  it('resets the flat preview when the session source switches', async () => {
    const channelCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'channel_management'],
    };
    connection.capabilities = channelCapabilities;
    workspace.capabilities = channelCapabilities;
    setChannelCatalog();
    active.sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
      sourceType: 'default',
    }));
    active.data = active.sessions;
    const channelSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ding-one-session',
        displayName: 'DingTalk one',
        workspaceCwd: '/tmp/project',
        sourceType: 'channel',
        sourceId: 'ding-one',
      },
    ];
    useSessions.mockImplementation(
      (options?: { archiveState?: string; sourceType?: string }) => {
        if (options?.archiveState === 'archived') {
          return { ...archived, data: archived.sessions };
        }
        if (options?.sourceType === 'channel') {
          return {
            ...active,
            sessions: channelSessions,
            data: channelSessions,
          };
        }
        return { ...active, sessions: active.sessions, data: active.sessions };
      },
    );

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const expandButton = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => /^Show \d+ more$/.test(button.textContent ?? ''),
      );
    expect(container.textContent).toContain('Preview session 5');
    act(() => click(expandButton()!));
    expect(container.textContent).toContain('Preview session 15');

    await switchSessionSource('Channels');
    await switchSessionSource('Tasks');

    expect(container.textContent).toContain('Preview session 5');
    expect(container.textContent).not.toContain('Preview session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  // 【補足】プレビュー内の並び順が変わっても、編集したセッションは表示され続けること。
  it('keeps an edited session visible when the preview order changes', async () => {
    active.sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Preview session ${index + 1}`,
      workspaceCwd: '/tmp/project',
    }));

    renderSidebar({
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await ensureWorkspaceExpanded('project');
    await act(async () => {
      click(inlineSessionAction('Preview session 5', 'Rename')!);
      await Promise.resolve();
    });
    const input = container.querySelector<HTMLInputElement>('input');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'Renaming five');
      active.sessions = [
        {
          sessionId: 'session-fresh',
          displayName: 'A fresh session',
          workspaceCwd: '/tmp/project',
        },
        ...active.sessions,
      ];
      renderSidebar({
        sessionActions: { items: ['rename'], inlineItems: ['rename'] },
      });
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe(
      'Renaming five',
    );
  });

  // 【補足】再取得中に検索しても、確定済みのセッションを表示し続け「読み込み中」を出さないこと。
  it('keeps settled sidebar sessions while searching during a refresh', async () => {
    active.sessions = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    active.loading = true;

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'no-match');
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Task session');
    expect(searchInput.value).toBe('no-match');
    expect(container.textContent).not.toContain('Loading sessions...');
  });

  // 【補足】再取得が失敗した後に検索しても、確定済みのセッションを表示し続けること。
  it('keeps settled sidebar sessions while searching after a refresh failed', async () => {
    active.sessions = [
      {
        sessionId: 'task-session',
        displayName: 'Task session',
        workspaceCwd: '/tmp/project',
        sourceType: 'default',
      },
    ];
    active.error = new Error('daemon restarted');

    renderSidebar();
    await ensureWorkspaceExpanded('project');
    const searchInput = await openSessionSearch();
    await act(async () => {
      setInputValue(searchInput, 'no-match');
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Task session');
    expect(searchInput.value).toBe('no-match');
    expect(container.textContent).not.toContain('Failed to load sessions');
  });

  // 【補足】最初のページ読み込み中は「Loading sessions...」を出さず静かに読み込むこと。
  it('loads the first page silently', async () => {
    active.sessions = [];
    active.loading = true;
    useSessions.mockImplementation((options?: { archiveState?: string }) => {
      const state = options?.archiveState === 'archived' ? archived : active;
      return { ...state, data: undefined };
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).not.toContain('Loading sessions...');
  });

  // 【補足】バックグラウンド再取得中でも、確定済みの「No sessions.」表示を保つこと。
  it('keeps the settled empty notice while a background refresh is in flight', async () => {
    active.sessions = [];
    active.loading = true;

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('No sessions.');
    expect(container.textContent).not.toContain('Loading sessions...');
  });

  // 【補足】バックグラウンド再取得が失敗しても、確定済みの空表示を保ちエラーを出さないこと。
  it('keeps the settled empty notice when a background refresh failed', async () => {
    active.sessions = [];
    active.error = new Error('daemon restarted');

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('No sessions.');
    expect(container.textContent).not.toContain('Failed to load sessions');
  });

  // 【補足】最初のページ読み込みが失敗したら、再試行ボタンを出し、押すと reload すること。
  it('offers a retry when the first page load failed', async () => {
    active.sessions = [];
    active.error = new Error('daemon restarted');
    useSessions.mockImplementation((options?: { archiveState?: string }) => {
      const state = options?.archiveState === 'archived' ? archived : active;
      return { ...state, data: undefined };
    });

    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(container.textContent).toContain('Failed to load sessions');
    const retry = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Failed to load sessions'));
    expect(retry).toBeDefined();
    await act(async () => {
      click(retry!);
      await Promise.resolve();
    });
    expect(active.reload).toHaveBeenCalled();
  });
});

// 【補足】Live グループ（音声チャット用の特別なワークスペース kind: 'live'）の表示を検証する。
// setLivePresence で音声接続の状態（connecting 等）を模擬し、読み込み中の Voice 行や詳細ポップオーバーを確認する。
describe('WebShellSidebar Live group', () => {
  // 【補足】読み込み中は本物の Voice chat 行を使い、カタログ再取得で置き換わったら消えること。
  it('uses the real Voice chat row for loading and removes it on catalog refresh', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    let sessions: DaemonSessionSummary[] = [
      {
        sessionId: 'voice-session',
        workspaceCwd: liveWorkspace.cwd,
        displayName: 'Voice chat',
        sourceType: 'qwen-live',
        sourceId: 'realtime_voice:voice-call',
      },
    ];
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd ? sessions : [],
    );
    const onLoadSession = vi.fn();
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
      onLoadSession,
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
    expect(
      container.querySelector('[data-live-starting-session]'),
    ).not.toBeNull();
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    await act(async () => click(voiceRow!));
    expect(onLoadSession).toHaveBeenCalledWith('voice-session', '/tmp/live');

    sessions = [];
    await act(async () => {
      useSessionCatalogController(
        workspace.client as unknown as DaemonClient,
      ).refreshWorkspace('/tmp/live');
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Voice chat');
    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
  });

  // 【補足】別のワークスペースを選択中は、保留中の Voice 行を隠すこと。
  it('hides the pending Voice row when another workspace is selected', async () => {
    renderSidebar({ showLive: true });
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'connecting',
      });
    });
    expect(
      container.querySelector('[data-live-pending-workspace]'),
    ).not.toBeNull();
    await selectSidebarWorkspaceFilter('other');
    expect(container.querySelector('[data-live-pending-workspace]')).toBeNull();
  });

  // 【補足】まず読み込み中の Voice 行を即表示し、作成されたセッションを再取得なしで表示すること。
  it('shows a loading Voice row immediately, then the created session without refresh', async () => {
    renderSidebar({ showLive: true });
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'connecting',
      });
    });
    expect(
      container.querySelector('[data-live-pending-workspace]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-live-pending-session]'),
    ).not.toBeNull();

    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [{ sessionId: 'voice-session', displayName: 'Voice chat' }]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Voice chat');
    expect(container.querySelector('[data-live-pending-workspace]')).toBeNull();
    expect(container.querySelector('[data-live-pending-session]')).toBeNull();
    expect(
      container.querySelector('[data-live-starting-session]'),
    ).not.toBeNull();
  });
  // 【補足】ホバー詳細に「開始中」の表示を出し、presence がクリアされたら消えること。
  it('shows the starting cue in the hover details until presence clears', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [
            {
              sessionId: 'voice-session',
              workspaceCwd: liveWorkspace.cwd,
              displayName: 'Voice chat',
              sourceType: 'qwen-live',
              sourceId: 'realtime_voice:voice-call',
            },
          ]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    await act(async () => {
      voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Preparing voice chat',
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, undefined);
    });
    const settled = document.querySelector('[role="dialog"]')?.textContent;
    expect(settled).toContain('Idle');
    expect(settled).not.toContain('Preparing voice chat');
  });
  // 【補足】Voice 行が開始中でも、隠れているバックグラウンド作業を詳細に明記すること。
  it('names hidden background work while the voice row is starting', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [
            {
              sessionId: 'voice-session',
              workspaceCwd: liveWorkspace.cwd,
              displayName: 'Voice chat',
              sourceType: 'qwen-live',
              sourceId: 'realtime_voice:voice-call',
              hasRunningBackgroundTasks: true,
            },
          ]
        : [],
    );
    act(() => {
      setLivePresence(workspace.client as unknown as DaemonClient, {
        state: 'starting',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: liveWorkspace.cwd,
          sessionId: 'voice-session',
        },
      });
    });
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const voiceRow = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes('Voice chat'));
    expect(voiceRow).toBeDefined();
    expect(
      container.querySelector('[data-web-shell-session-background-running]'),
    ).toBeNull();
    await act(async () => {
      voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    const details = document.querySelector('[role="dialog"]')?.textContent;
    expect(details).toContain('Preparing voice chat');
    expect(details).toContain('Background tasks running');
  });
  // 【補足】権限承認待ち・ユーザー入力待ちの表示が、開始中の表示より優先されること。
  it.each([
    ['isWaitingForPermission', 'Needs approval'],
    ['isWaitingForUserQuestion', 'User input needed'],
  ] as const)(
    'keeps %s ahead of the starting cue in the hover details',
    async (flag, expected) => {
      const liveWorkspace: DaemonWorkspaceCapability = {
        id: 'live',
        cwd: '/tmp/live',
        primary: false,
        trusted: true,
        kind: 'live',
      };
      const voiceSession: DaemonSessionSummary = {
        sessionId: 'voice-session',
        workspaceCwd: liveWorkspace.cwd,
        displayName: 'Voice chat',
        sourceType: 'qwen-live',
        sourceId: 'realtime_voice:voice-call',
        ...(flag === 'isWaitingForPermission'
          ? { isWaitingForPermission: true }
          : { isWaitingForUserQuestion: true }),
      };
      useWorkspaceSessionCatalog(async (cwd) =>
        cwd === liveWorkspace.cwd ? [voiceSession] : [],
      );
      act(() => {
        setLivePresence(workspace.client as unknown as DaemonClient, {
          state: 'starting',
          callId: 'voice-call',
          coordinator: {
            workspaceCwd: liveWorkspace.cwd,
            sessionId: 'voice-session',
          },
        });
      });
      renderSidebar({
        showLive: true,
        workspaces: [...capabilities.workspaces, liveWorkspace],
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const voiceRow = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((row) => row.textContent?.includes('Voice chat'));
      expect(voiceRow).toBeDefined();
      await act(async () => {
        voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      const details = document.querySelector('[role="dialog"]')?.textContent;
      expect(details).toContain(expected);
      expect(details).not.toContain('Preparing voice chat');
    },
  );
  // 【補足】既定（showLive 未指定）では Live セッションを隠すこと。
  it('hides Live sessions by default', async () => {
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    renderSidebar({
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });

    expect(container.textContent).not.toContain('Live');
    expect(listWorkspaceSessions).not.toHaveBeenCalledWith(
      liveWorkspace.cwd,
      expect.anything(),
    );
  });

  // 【補足】Live セッションを表示しても、その実体である Conversations ワークスペース名やパスは見せないこと。
  it('shows Live sessions without exposing the backing Conversations workspace', async () => {
    enableChannelOrganization();
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/Users/test/Documents/Qwen Code/Conversations',
      displayName: 'Conversations',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    const channelCatalog = useWorkspaceSessionCatalog(async (cwd) =>
      cwd === liveWorkspace.cwd
        ? [{ sessionId: 'live-session', displayName: 'Voice check' }]
        : [],
    );
    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
    });

    expect(container.textContent).toContain('Live');
    expect(container.textContent).not.toContain('Conversations');
    const liveToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Live'));
    expect(liveToggle).toBeDefined();
    expect(
      liveToggle?.parentElement?.querySelector('[aria-label="New session"]'),
    ).toBeNull();

    await expandWorkspace('Live');

    expect(container.textContent).toContain('Voice check');
    expect(listWorkspaceSessions).toHaveBeenCalledWith(
      liveWorkspace.cwd,
      expect.objectContaining({
        archiveState: 'active',
        sourceType: 'default',
      }),
    );

    await switchSessionSource('Channels');
    expect(
      listWorkspaceSessions.mock.calls.findLast(
        ([cwd]) => cwd === liveWorkspace.cwd,
      )?.[1],
    ).toEqual(
      expect.objectContaining({
        archiveState: 'active',
        sourceType: 'default',
      }),
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    // Sections start expanded, so non-live workspaces legitimately load
    // their own channel catalog; the live section must never join in.
    // 【訳】セクションは展開状態で始まるので、Live 以外のワークスペースが自分のチャネルカタログを
    // 読み込むのは正当。しかし Live セクションは決して加わってはならない。
    expect(channelCatalog.channelCatalogCwds).not.toContain(liveWorkspace.cwd);
    expect(container.textContent).not.toContain('Other channels');
    expect(container.textContent).toContain('Voice check');
  });
});

// 【補足】Live 中のセッションがピン留めもされている場合の表示を検証する。
describe('WebShellSidebar pinned live session rows', () => {
  async function settle(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // 【補足】信頼済みワークスペースで Live 中かつピン留めのセッションが、重複せず 1 回だけ描画されること。
  it('renders a pinned session that is live in a trusted workspace once', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    const liveWorkspace: DaemonWorkspaceCapability = {
      id: 'live',
      cwd: '/tmp/live',
      displayName: 'Conversations',
      primary: false,
      trusted: true,
      kind: 'live',
    };
    useWorkspaceSessionCatalog(async (cwd, options) => {
      if (cwd !== liveWorkspace.cwd) return [];
      const session = {
        sessionId: 'live-pinned',
        workspaceCwd: cwd,
        displayName: 'Live pinned',
        isPinned: true,
      };
      if (options?.group === 'pinned') return [session];
      if (options?.archiveState === 'active') return [session];
      return [];
    });

    renderSidebar({
      showLive: true,
      workspaces: [...capabilities.workspaces, liveWorkspace],
      sessionActions: { items: ['rename'], inlineItems: ['rename'] },
    });
    await settle();
    await expandWorkspace('Live');

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).filter((row) => row.textContent?.includes('Live pinned'));
    expect(rows).toHaveLength(1);

    const rename = inlineSessionAction('Live pinned', 'Rename');
    expect(rename?.disabled).toBe(false);
    await act(async () => {
      click(rename!);
      await Promise.resolve();
    });
    expect(
      container.querySelectorAll('form[class*="renameForm"]'),
    ).toHaveLength(1);
  });
});

// 【補足】アーカイブ済みセッションのエクスポート（会話記録のダウンロード）操作を検証する。
describe('WebShellSidebar archived session export', () => {
  const exportResult = {
    content: '<p>exported</p>',
    filename: 'session.html',
    mimeType: 'text/html',
    format: 'html' as const,
  };

  // 【補足】ダウンロード処理はブラウザ API（URL.createObjectURL と <a>.click()）を使うため、
  // jsdom で実際のダウンロードが起きないようスタブ化する。
  beforeEach(() => {
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:session-export'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    exportArchivedSession.mockResolvedValue(exportResult);
  });

  // 【補足】items と export 機能の組み合わせごとに、アーカイブ行に出るボタンの一覧が正確に一致すること。
  it.each([
    {
      items: ['rename', 'export', 'archive', 'delete'] as const,
      exportCapability: true,
      labels: ['Export conversation record', 'More actions', 'Restore'],
    },
    {
      items: ['rename', 'export', 'archive', 'delete'] as const,
      exportCapability: false,
      labels: ['More actions', 'Restore'],
    },
    {
      items: ['export', 'archive'] as const,
      exportCapability: true,
      labels: ['Export conversation record', 'Restore'],
    },
    {
      items: ['export'] as const,
      exportCapability: true,
      labels: ['Export conversation record'],
    },
    { items: [] as const, exportCapability: true, labels: [] },
  ])(
    'renders archived actions $labels cleanly in archivedCardActions',
    async ({ items, exportCapability, labels }) => {
      connection.capabilities = {
        ...capabilities,
        features: [
          ...capabilities.features,
          ...(exportCapability ? ['workspace_archived_session_export'] : []),
        ],
      };
      archived.sessions.push({
        sessionId: 'inline-archive',
        displayName: 'Inline archive',
        workspaceCwd: '/tmp/project',
        isArchived: true,
      });
      renderSidebar({ sessionActions: { items, inlineItems: [] } });
      await openArchiveSettings();
      const row = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="archivedRow"]'),
      ).find((element) => element.textContent?.includes('Inline archive'))!;
      expect(
        Array.from(row.querySelectorAll('button')).map((button) =>
          button.getAttribute('aria-label'),
        ),
      ).toEqual(labels);
      for (const button of row.querySelectorAll('button')) {
        expect(button.title).toBe(button.getAttribute('aria-label'));
      }
      if (labels.length > 0) {
        expect(
          row.querySelector('[class*="archivedCardActions"]'),
        ).not.toBeNull();
      } else {
        expect(row.querySelector('[class*="archivedCardActions"]')).toBeNull();
      }
      if (labels.includes('More actions')) {
        expect(await openSessionMenuItems('Inline archive')).toEqual([
          'Rename',
          'Delete',
        ]);
      }
    },
  );

  // 【補足】アーカイブ用エクスポート機能が無ければ Export を出さないこと。
  it('hides export without the archived export capability', async () => {
    archived.sessions.push({
      sessionId: 'archived-primary',
      displayName: 'Archived primary',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    expect(
      inlineSessionAction('Archived primary', 'Export conversation record'),
    ).toBeUndefined();

    const trigger = sessionAction('Archived primary');
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });

    expect(
      Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).some((item) => item.textContent?.includes('Export')),
    ).toBe(false);
  });

  // 【補足】未信頼ワークスペースのアーカイブ行には Export を出さないこと。
  it('hides export for an untrusted archived workspace', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push({
      sessionId: 'archived-untrusted',
      displayName: 'Archived untrusted',
      workspaceCwd: '/tmp/danger',
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    expect(sessionAction('Archived untrusted')).toBeUndefined();
    expect(
      inlineSessionAction('Archived untrusted', 'Export conversation record'),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Archived untrusted', 'Restore'),
    ).toBeUndefined();
    expect(deleteSessionsData).not.toHaveBeenCalled();
    expect(unarchiveSessionsData).not.toHaveBeenCalled();
  });

  // 【補足】未信頼 primary のアーカイブ行には操作を一切出さないこと。
  it('keeps an untrusted primary archived row action-free', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_export',
        'workspace_archived_session_export',
      ],
      workspaces: capabilities.workspaces.map((entry) =>
        entry.primary ? { ...entry, trusted: false } : entry,
      ),
    };
    workspace.capabilities = connection.capabilities;
    archived.sessions.push({
      sessionId: 'untrusted-primary-archived',
      workspaceCwd: '/tmp/project',
      displayName: 'Untrusted primary archived',
      isArchived: true,
    });
    archived.deleteSession.mockClear();
    archived.unarchiveSession.mockClear();

    renderSidebar({
      sessionActions: {
        items: [
          'details',
          'rename',
          'pin',
          'group',
          'archive',
          'export',
          'delete',
        ],
      },
    });
    await openArchiveSettings();

    expect(sessionAction('Untrusted primary archived')).toBeUndefined();
    expect(
      inlineSessionAction(
        'Untrusted primary archived',
        'Export conversation record',
      ),
    ).toBeUndefined();
    expect(
      inlineSessionAction('Untrusted primary archived', 'Restore'),
    ).toBeUndefined();
    expect(archived.unarchiveSession).not.toHaveBeenCalled();
    expect(archived.deleteSession).not.toHaveBeenCalled();
    expect(exportArchivedSession).not.toHaveBeenCalled();
  });

  // 【補足】同じ ID のアーカイブ行は、それぞれ所属ワークスペースのクライアント経由でエクスポートすること。
  it('exports equal-id archived rows through their owning workspaces', async () => {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_archived_session_export'],
    };
    archived.sessions.push({
      sessionId: 'same-session',
      displayName: 'Primary archive',
      isArchived: true,
    });
    let releasePrimary!: (value: typeof exportResult) => void;
    const primaryExport = vi.fn(
      () =>
        new Promise<typeof exportResult>((resolve) => {
          releasePrimary = resolve;
        }),
    );
    const secondaryExport = vi.fn().mockResolvedValue(exportResult);
    workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      listWorkspaceSessions: async (options?: { archiveState?: string }) =>
        cwd === '/tmp/other' && options?.archiveState === 'archived'
          ? [
              {
                sessionId: 'same-session',
                displayName: 'Secondary archive',
                workspaceCwd: cwd,
                isArchived: true,
              },
            ]
          : [],
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      archiveSessionsData,
      unarchiveSessionsData,
      exportArchivedSession:
        cwd === '/tmp/project' ? primaryExport : secondaryExport,
    }));
    renderSidebar();
    await openArchiveSettings();

    expect(sessionAction('Primary archive')).toBeDefined();
    expect(sessionAction('Secondary archive')).toBeDefined();
    try {
      await act(async () => {
        click(
          inlineSessionAction('Primary archive', 'Export conversation record')!,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        inlineSessionAction('Primary archive', 'Export conversation record')
          ?.disabled,
      ).toBe(true);
      const secondaryItem = inlineSessionAction(
        'Secondary archive',
        'Export conversation record',
      );
      expect(secondaryItem?.disabled).toBe(false);
      await act(async () => {
        click(secondaryItem!);
        await Promise.resolve();
      });

      expect(secondaryExport).toHaveBeenCalledWith('same-session', {
        format: 'html',
      });
      await act(async () => {
        releasePrimary(exportResult);
        await Promise.resolve();
      });
    } finally {
      await act(async () => {
        releasePrimary?.(exportResult);
        await Promise.resolve();
      });
    }

    expect(primaryExport).toHaveBeenCalledWith('same-session', {
      format: 'html',
    });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });
});

// 【補足】セッション行の Archive 操作が二重に表示されないこと（重複排除）を検証する。
// 過去にインライン操作群と … メニューの両方に Archive が出るバグがあった。
describe('WebShellSidebar session toolbar archive action dedupe', () => {
  function enableOrganization(): void {
    connection.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'session_organization'],
    };
    workspace.capabilities = connection.capabilities;
  }

  // Sessions from a trusted secondary workspace resolve to the
  // "restricted" scope: read-only rows that may still show pin and
  // archive when the qualified REST core is enabled — the exact state
  // that used to render two archive actions.
  // 【訳】信頼済み secondary のセッションは「restricted（制限付き）」スコープになる: 読み取り専用の行だが、
  // workspace_qualified_rest_core が有効ならピンとアーカイブは表示されうる。
  // これはまさに、以前アーカイブ操作が 2 つ描画されていた状態である。
  async function pinnedSecondaryCatalog(
    cwd: string,
    options?: { group?: string },
  ): Promise<DaemonSessionSummary[]> {
    return cwd === '/tmp/other' && options?.group === 'pinned'
      ? [
          {
            sessionId: 'pinned-secondary',
            workspaceCwd: cwd,
            displayName: 'Pinned secondary',
            isPinned: true,
          },
        ]
      : [];
  }

  function sessionRow(label: string): HTMLElement {
    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((candidate) => candidate.textContent?.includes(label));
    expect(row).toBeDefined();
    return row!;
  }

  function archiveButtonsInRow(label: string): HTMLButtonElement[] {
    return Array.from(
      sessionRow(label).querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Archive"]',
      ),
    );
  }

  async function settle(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function countArchiveMenuItemsInRow(label: string): Promise<number> {
    const trigger = sessionAction(label);
    expect(trigger).toBeDefined();
    await act(async () => {
      click(trigger!);
      await Promise.resolve();
    });
    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).filter((item) => item.textContent?.includes('Archive')).length;
  }

  // 【補足】操作の担当（インライン/メニュー）が切り替わっても、Archive メニュー項目は 1 つだけであること。
  it('keeps one archive menu item when ownership changes', async () => {
    enableOrganization();
    useWorkspaceSessionCatalog(pinnedSecondaryCatalog);

    renderSidebar({ sessionActions: { inlineItems: ['pin'] } });
    await settle();
    expect(inlineSessionAction('Pinned secondary', 'Unpin')).toBeDefined();
    expect(archiveButtonsInRow('Pinned secondary')).toHaveLength(0);
    expect(
      sessionRow('Pinned secondary').querySelectorAll(
        '[class*="sessionActions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Pinned secondary')).toBe(1);
  });

  // 【補足】読み取り専用の操作群だけが担当する場合も、Archive が残ること。
  it('keeps archive when the read-only cluster is the sole owner', async () => {
    useWorkspaceSessionCatalog(async (cwd, options) =>
      cwd === '/tmp/other' && options?.archiveState === 'active'
        ? [
            {
              sessionId: 'secondary-only',
              workspaceCwd: cwd,
              displayName: 'Secondary only',
            },
          ]
        : [],
    );
    renderSidebar({
      sessionActions: { items: ['archive'] },
    });
    await expandWorkspace('other');
    expect(archiveButtonsInRow('Secondary only')).toHaveLength(0);
    expect(
      sessionRow('Secondary only').querySelectorAll(
        '[class*="sessionActions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Secondary only')).toBe(1);
  });

  // 【補足】既定設定でも Archive メニュー項目はちょうど 1 つであること。
  it('keeps exactly one archive menu item by default', async () => {
    enableOrganization();
    useWorkspaceSessionCatalog(pinnedSecondaryCatalog);

    renderSidebar();
    await settle();

    expect(archiveButtonsInRow('Pinned secondary')).toHaveLength(0);
    expect(
      sessionRow('Pinned secondary').querySelectorAll(
        'button[aria-label="More actions"]',
      ),
    ).toHaveLength(1);
    expect(await countArchiveMenuItemsInRow('Pinned secondary')).toBe(1);
  });
});

// 【補足】「Manage workspaces…」（ワークスペース一覧・管理画面）への入口の検証。
describe('WebShellSidebar manage workspaces entry', () => {
  // 【補足】Projects 見出しの入口から Workspaces 概要画面を開けること。
  it('opens the Workspaces overview from the Projects header', async () => {
    const onOpenWorkspacesOverview = vi.fn();
    renderSidebar({ onOpenWorkspacesOverview });
    await act(async () => {
      await Promise.resolve();
    });
    const entry = container.querySelector<HTMLButtonElement>(
      '[data-testid="manage-workspaces"]',
    );
    expect(entry).not.toBeNull();
    expect(entry!.getAttribute('aria-label')).toBe('Manage workspaces…');
    expect(entry!.closest('[class*="projectsHeader"]')).not.toBeNull();
    await act(async () => {
      entry!.click();
    });
    expect(onOpenWorkspacesOverview).toHaveBeenCalledTimes(1);
  });

  // 【補足】フッター項目は既定では出ず、footer で明示的に指定したときだけ出る。ロック時は出さないこと。
  it('renders the opt-in footer entry outside the default set and honours the locked gate', async () => {
    const onOpenWorkspacesOverview = vi.fn();
    // Not part of the default footer items.
    // 【訳】既定のフッター項目には含まれない。
    renderSidebar({ onOpenWorkspacesOverview });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
    renderSidebar({
      onOpenWorkspacesOverview,
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="footer-workspaces-overview"]',
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onOpenWorkspacesOverview).toHaveBeenCalledTimes(1);
    // Opting into the footer item without wiring the handler must not
    // render a dead control.
    // 【訳】フッター項目を指定してもハンドラが未配線なら、押しても何も起きないコントロールを描画してはならない。
    renderSidebar({
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
    // A locked sidebar shows no workspaces-overview surface at all.
    // 【訳】ロック中のサイドバーには、ワークスペース概要の画面要素を一切出さない。
    renderSidebar({
      onOpenWorkspacesOverview,
      footer: { items: ['settings', 'workspacesOverview', 'collapse'] },
      lockedWorkspaceCwd: '/tmp/other',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="footer-workspaces-overview"]'),
    ).toBeNull();
  });

  // 【補足】ハンドラ未配線またはロック時は入口を隠すこと。
  it('hides the entry when unwired or when the sidebar is locked to one workspace', async () => {
    renderSidebar({});
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).toBeNull();
    renderSidebar({
      onOpenWorkspacesOverview: vi.fn(),
      lockedWorkspaceCwd: '/tmp/other',
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="manage-workspaces"]'),
    ).toBeNull();
  });
});

// 【補足】standalone（ワークスペースに属さない「No workspace」チャット）セッションの表示と操作を検証する。
// listStandaloneSessionsPage / archiveStandaloneSessions など、ワークスペースとは別の API を使う。
describe('WebShellSidebar standalone grouping', () => {
  // 【補足】デーモンが standalone を公開していなければ関連 UI を出さないこと。
  it('hides standalone UI when the daemon does not advertise it', () => {
    const unsupportedCapabilities = {
      ...capabilities,
      features: ['workspace_qualified_rest_core'],
    };
    connection.capabilities = unsupportedCapabilities;
    workspace.capabilities = unsupportedCapabilities;

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Archived');
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペースの表示オプション（絞り込み）で standalone セッションもフィルタされること。
  it('filters standalone sessions with the workspace display options', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-existing',
          displayName: 'Existing standalone conversation',
          context: { kind: 'standalone' },
        },
      ],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Existing standalone conversation'),
    );

    await selectSidebarWorkspaceFilter('other');
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    await selectSidebarWorkspaceFilter('No workspace');
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Existing standalone conversation'),
    );
  });

  // 【補足】グループ見出しから standalone の下書きを 1 つだけ開始し、一覧の再取得はしないこと。
  it('starts one standalone draft without refreshing the list from the group header', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-existing',
          displayName: 'Existing standalone conversation',
          context: { kind: 'standalone' },
        },
      ],
    });
    const onNewStandaloneSession = vi.fn(() => true);
    const onNewSession = vi.fn(() => false);
    renderSidebar({
      onNewStandaloneSession,
      onNewSession,
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });
    const newSession = container.querySelector<HTMLButtonElement>(
      '[data-testid="standalone-active-group"] button[aria-label="New session"]',
    );
    expect(newSession).not.toBeNull();
    const readsBeforeDraft = listStandaloneSessionsPage.mock.calls.length;

    await act(async () => click(newSession!));

    expect(onNewStandaloneSession).toHaveBeenCalledOnce();
    expect(onNewSession).not.toHaveBeenCalled();
    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(readsBeforeDraft);
  });

  // 【補足】Projects を折りたたんでもプロジェクト一覧はマウントされたまま（状態を保持）であること。
  it('keeps project lists mounted while Projects is collapsed', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
      'false',
    );
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await vi.waitFor(() =>
      expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1),
    );
    const projects = container.querySelector<HTMLButtonElement>(
      'button[class*="projectsHeaderToggle"]',
    )!;

    act(() => projects.click());
    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    act(() => projects.click());

    expect(listStandaloneSessionsPage).toHaveBeenCalledTimes(1);
  });

  // 【補足】Recent sessions の展開状態に関わらず、復元された standalone の所属情報を再取得すること。
  it.each([false, true])(
    'refreshes recovered standalone membership with Recent sessions expanded=%s',
    async (recentExpanded) => {
      window.localStorage.setItem(
        'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
        String(recentExpanded),
      );
      const standaloneCapabilities = {
        ...capabilities,
        features: [...capabilities.features, 'standalone_sessions_v1'],
      };
      connection.capabilities = standaloneCapabilities;
      workspace.capabilities = standaloneCapabilities;
      let isArchived = true;
      listStandaloneSessionsPage.mockImplementation(
        async ({ archiveState }: { archiveState: string }) => ({
          sessions:
            archiveState === (isArchived ? 'archived' : 'active')
              ? [
                  {
                    sessionId: 'standalone-recovered',
                    workspaceCwd: '/private/standalone/standalone-recovered',
                    displayName: 'Recovered conversation',
                    sourceType: 'standalone',
                    context: { kind: 'standalone' },
                    updatedAt: '2026-08-31T00:00:00.000Z',
                    isArchived,
                  },
                ]
              : [],
        }),
      );
      const props = {
        onLoadStandaloneSession: vi.fn(),
        onStandaloneNotice: vi.fn(),
      };
      renderSidebar({ ...props, standaloneSessionsReloadToken: 0 });
      await openArchiveSettings();
      await vi.waitFor(() =>
        expect(
          container.querySelector('[data-testid="standalone-archived-group"]')
            ?.textContent,
        ).toContain('Recovered conversation'),
      );
      listStandaloneSessionsPage.mockClear();

      isArchived = false;
      renderSidebar({ ...props, standaloneSessionsReloadToken: 1 });

      await vi.waitFor(() => {
        expect(listStandaloneSessionsPage).toHaveBeenCalledWith({
          archiveState: 'archived',
          pageSize: 50,
        });
        expect(
          container.querySelector(
            recentExpanded
              ? '[data-testid="recent-sessions"]'
              : '[data-testid="standalone-active-group"]',
          )?.textContent,
        ).toContain('Recovered conversation');
        expect(
          container.querySelector('[data-testid="standalone-archived-group"]')
            ?.textContent ?? '',
        ).not.toContain('Recovered conversation');
      });
    },
  );

  // 【補足】アーカイブと復元の後に、standalone の両グループ（アクティブ/アーカイブ）を再取得すること。
  it('refreshes both standalone groups after archive and restore', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:recent-sessions',
      'false',
    );
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    const sessionId = 'standalone-moving';
    let isArchived = false;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === (isArchived ? 'archived' : 'active')
            ? [
                {
                  sessionId,
                  workspaceCwd: `/private/standalone/${sessionId}`,
                  displayName: 'Moving conversation',
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                  isArchived,
                },
              ]
            : [],
      }),
    );
    archiveSessionsData.mockResolvedValue({
      archived: [sessionId],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    });
    unarchiveSessionsData.mockResolvedValue({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Moving conversation'),
    );
    listStandaloneSessionsPage.mockClear();

    const archiveItem = await openSessionMenuItem(
      'Moving conversation',
      'Archive',
    );
    isArchived = true;
    await act(async () => {
      click(archiveItem);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'active',
        ),
      ).toHaveLength(1);
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="standalone-archived-group"]')
          ?.textContent,
      ).toContain('Moving conversation');
      expect(
        container.querySelector('[data-testid="standalone-active-group"]'),
      ).toBeNull();
    });

    listStandaloneSessionsPage.mockClear();
    const restoreItem = inlineSessionAction('Moving conversation', 'Restore');
    expect(restoreItem).toBeDefined();
    isArchived = false;
    await act(async () => {
      click(restoreItem!);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'active',
        ),
      ).toHaveLength(1);
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="standalone-active-group"]')
          ?.textContent,
      ).toContain('Moving conversation');
      expect(
        container.querySelector('[data-testid="standalone-archived-group"]'),
      ).toBeNull();
    });
  });

  // 【補足】standalone チャットも共通のセッション行コンポーネントで描画すること。
  it('renders standalone chats with the shared session row', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    connection.sessionId = 'standalone-active';
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-active',
          displayName: 'Standalone active chat',
          workspaceCwd: '/private/standalone/standalone-active',
          context: { kind: 'standalone' },
        },
      ],
    });

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['details', 'archive'] },
    });

    let row: HTMLDivElement | undefined;
    await vi.waitFor(() => {
      row = Array.from(
        container.querySelectorAll<HTMLDivElement>('[role="button"]'),
      ).find((entry) => entry.textContent?.includes('Standalone active chat'));
      expect(row).toBeDefined();
      expect(row!.tabIndex).toBe(0);
      expect(row!.getAttribute('aria-current')).toBe('page');
      expect(
        row!.querySelector('button[aria-label="More actions"]'),
      ).not.toBeNull();
    });
    await act(async () => {
      row?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 320));
    });
    const details = document.body.querySelector('[role="dialog"]');
    expect(details?.textContent).toContain('No workspace');
    expect(details?.textContent).not.toContain('/private/standalone');
  });

  // 【補足】現在接続中の no-workspace 行では Delete を無効化したままにすること。
  it('keeps delete disabled on the current no-workspace row', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    connection.sessionId = 'standalone-current';
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? []
            : [
                {
                  sessionId: 'standalone-current',
                  displayName: 'Current standalone chat',
                  context: { kind: 'standalone' },
                },
                {
                  sessionId: 'standalone-other',
                  displayName: 'Other standalone chat',
                  context: { kind: 'standalone' },
                },
              ],
      }),
    );

    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
      sessionActions: { items: ['delete'], inlineItems: ['delete'] },
    });
    await vi.waitFor(() => {
      expect(
        inlineSessionAction('Current standalone chat', 'Delete'),
      ).toBeDefined();
    });

    // The attached no-workspace session answers `session_busy`, so the row must
    // not offer a delete that can never succeed (#12619, option A): it stays
    // disabled, like on main, and says what unblocks it.
    // 【訳】接続中の no-workspace セッションは `session_busy` を返すので、行は決して成功しない削除を
    // 提示してはならない（#12619、案 A）。main と同様に無効化したまま、何をすれば解除されるかを示す。
    const current = inlineSessionAction('Current standalone chat', 'Delete')!;
    expect(current.disabled).toBe(true);
    expect(current.title).toContain('Open another chat first');

    // The guard is about the attachment, not about standalone sessions: a
    // no-workspace row this tab is not attached to stays deletable.
    // 【訳】このガードは「接続中かどうか」に関するもので、standalone セッション一般の話ではない。
    // このタブが接続していない no-workspace 行は削除可能なままである。
    const other = inlineSessionAction('Other standalone chat', 'Delete');
    expect(other).toBeDefined();
    expect(other!.disabled).toBe(false);
  });

  // 【補足】「No workspace」を Projects の隣に置き、ワークスペースにロックされているときは隠すこと。
  it('puts No workspace beside Projects and hides it for a locked workspace', async () => {
    listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-active',
          displayName: 'Standalone active chat',
          workspaceCwd: '/private/standalone/standalone-active',
          context: { kind: 'standalone' },
        },
      ],
    });
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });

    const group = container.querySelector(
      '[data-testid="standalone-active-group"]',
    );
    expect(group).not.toBeNull();
    expect(group!.closest('[class*="workspaceList"]')).toBeNull();
    expect(group!.closest('[hidden]')).toBeNull();
    expect(listStandaloneSessionsPage).toHaveBeenCalledWith({
      archiveState: 'active',
      pageSize: 50,
    });

    listStandaloneSessionsPage.mockClear();
    renderSidebar({
      lockedWorkspaceCwd: '/tmp/other',
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="standalone-active-group"]'),
    ).toBeNull();
    expect(listStandaloneSessionsPage).not.toHaveBeenCalled();
  });

  // 【補足】standalone のアーカイブを設定画面の共通アーカイブ一覧の中に読み込むこと。
  it('loads standalone archive inside the shared settings archive list', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? [
                {
                  sessionId: 'standalone-archived',
                  displayName: 'Archived without workspace',
                  context: { kind: 'standalone' },
                  isArchived: true,
                },
              ]
            : [],
      }),
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Archived without workspace');
    });
    const group = container.querySelector(
      '[data-testid="standalone-archived-group"]',
    );
    expect(group).not.toBeNull();
    expect(group!.closest('[class*="archivedList"]')).not.toBeNull();
  });

  // 【補足】カテゴリを離れたら standalone アーカイブをアンマウントし、再訪時に再取得すること。
  it('unmounts standalone archives on category exit and refreshes on re-entry', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockImplementation(
      async ({ archiveState }: { archiveState: string }) => ({
        sessions:
          archiveState === 'archived'
            ? [
                {
                  sessionId: 'standalone-archived',
                  displayName: 'Archived without workspace',
                  context: { kind: 'standalone' },
                  isArchived: true,
                },
              ]
            : [],
      }),
    );
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(1),
    );
    archiveSettingsOpen = false;
    renderSidebar(renderedSidebarProps);
    expect(archivedSessionsTarget.textContent).toBe('');

    await openArchiveSettings();
    await vi.waitFor(() =>
      expect(
        listStandaloneSessionsPage.mock.calls.filter(
          ([options]) => options.archiveState === 'archived',
        ),
      ).toHaveLength(2),
    );
  });

  // 【補足】設定画面のアーカイブ一覧は、サイドバーの検索条件とは無関係に表示すること。
  it('shows settings archives independently of the sidebar search', async () => {
    archived.sessions.push({
      sessionId: 'archive-search-independent',
      displayName: 'Unrelated archived conversation',
      workspaceCwd: '/tmp/project',
      isArchived: true,
    } as DaemonSessionSummary);
    renderSidebar();
    const input = await openSessionSearch();
    act(() => setInputValue(input, 'does not match archive'));
    await act(async () => {
      click(
        document.querySelector<HTMLButtonElement>(
          '[role="dialog"] button[aria-label="close"]',
        )!,
      );
      await Promise.resolve();
    });

    await openArchiveSettings();
    expect(archivedSessionsTarget.textContent).toContain(
      'Unrelated archived conversation',
    );
    expect(container.querySelector('aside')?.textContent).not.toContain(
      'Unrelated archived conversation',
    );
  });

  // 【補足】アーカイブ行をワークスペースのラベルごとにグループ化すること。
  it('groups archived rows under their workspace labels', async () => {
    const groupedCapabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) => ({
        ...entry,
        displayName:
          entry.id === 'primary'
            ? 'Primary label'
            : entry.id === 'secondary'
              ? 'Secondary label'
              : undefined,
      })),
    };
    connection.capabilities = groupedCapabilities;
    workspace.capabilities = groupedCapabilities;
    archived.sessions.push(
      {
        sessionId: 'primary-archive',
        displayName: 'Primary archived row',
        isArchived: true,
      },
      {
        sessionId: 'secondary-archive',
        displayName: 'Secondary archived row',
        workspaceCwd: '/tmp/other',
        isArchived: true,
      },
      {
        sessionId: 'unknown-archive',
        displayName: 'Unknown archived row',
        workspaceCwd: '/tmp/unregistered',
        isArchived: true,
      },
    );
    renderSidebar({ workspaces: groupedCapabilities.workspaces });

    await openArchiveSettings();
    const sections = Array.from(container.querySelectorAll('section'));
    const sectionFor = (label: string) =>
      sections.find((section) =>
        section.firstElementChild?.textContent?.includes(label),
      );
    expect(sectionFor('Primary label')?.textContent).toContain(
      'Primary archived row',
    );
    expect(sectionFor('Primary label')?.getAttribute('aria-label')).toBe(
      'Archived: Primary label',
    );
    expect(sectionFor('Secondary label')?.textContent).toContain(
      'Secondary archived row',
    );
    expect(sectionFor('unregistered')?.textContent).toContain(
      'Unknown archived row',
    );
  });

  // 【補足】デーモンが primary の cwd を省略しても、アーカイブ行を表示し続けること。
  it('keeps archived rows visible when the daemon omits its primary cwd', async () => {
    const capabilitiesWithoutWorkspace = {
      ...capabilities,
      workspaceCwd: undefined,
      workspaces: [],
    };
    connection.workspaceCwd = '';
    connection.capabilities = capabilitiesWithoutWorkspace;
    workspace.capabilities = capabilitiesWithoutWorkspace;
    archived.sessions.push({
      sessionId: 'archive-without-cwd',
      displayName: 'Archive without cwd',
      isArchived: true,
    });
    renderSidebar({ workspaces: [] });

    await openArchiveSettings();

    const projectGroup = container.querySelector(
      'section[aria-label="Archived: Workspace"]',
    );
    expect(projectGroup?.textContent).toContain('Archive without cwd');
  });

  // 【補足】standalone アーカイブの読み込み失敗を、共通の再試行ボタンから再実行できること。
  it('retries a failed standalone archive load from the shared retry', async () => {
    const standaloneCapabilities = {
      ...capabilities,
      features: [...capabilities.features, 'standalone_sessions_v1'],
    };
    connection.capabilities = standaloneCapabilities;
    workspace.capabilities = standaloneCapabilities;
    listStandaloneSessionsPage.mockRejectedValue(new Error('offline'));
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    await openArchiveSettings();
    const retry = await vi.waitFor(() => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (entry) =>
          entry.textContent === 'Failed to load sessions. Click to retry.',
      );
      expect(button).toBeDefined();
      return button!;
    });
    listStandaloneSessionsPage.mockResolvedValue({ sessions: [] });
    const callsBeforeRetry = listStandaloneSessionsPage.mock.calls.length;

    await act(async () => retry.click());

    await vi.waitFor(() => {
      expect(listStandaloneSessionsPage.mock.calls.length).toBeGreaterThan(
        callsBeforeRetry,
      );
    });
  });
});

// 【補足】ゴール（goal: セッションに設定された長期目標と、その実行状態）のマーカー表示を検証する。
describe('WebShellSidebar goal markers', () => {
  const goalSession = (
    goal: NonNullable<DaemonSessionSummary['goal']>,
  ): DaemonSessionSummary =>
    makeSidebarSession('goal-session', { displayName: 'Goal session', goal });

  const rowFor = (label: string, root: ParentNode = container) =>
    Array.from(
      root.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((row) => row.textContent?.includes(label));

  // 【補足】実行中マーカーを表示し、マーカーのクリックでそのセッションを開くこと。
  it('renders the running marker and opens the session on marker click', async () => {
    active.sessions.push(
      goalSession({
        status: 'active',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
    );
    const onLoadSession = vi.fn();
    renderSidebar({ onLoadSession });
    await ensureWorkspaceExpanded('project');

    const row = rowFor('Goal session');
    expect(row).toBeDefined();
    const marker = row!.querySelector<HTMLElement>(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker).not.toBeNull();
    expect(marker!.querySelector('svg')!.getAttribute('data-status')).toBe(
      'running',
    );
    expect(marker!.tagName).toBe('BUTTON');
    expect(marker!.getAttribute('aria-label')).toBe(
      'Goal: In progress — ship it',
    );

    await act(async () => click(marker!));
    expect(onLoadSession).toHaveBeenCalledOnce();
    expect(onLoadSession).toHaveBeenCalledWith('goal-session', '/tmp/project');
  });

  // 【補足】PR バッジが無くゴールだけの行でも、操作ボタン用の幅を確保すること（レイアウトずれ防止）。
  it('reserves the actions width for a goal-only row without a PR badge', async () => {
    active.sessions.push(
      goalSession({
        status: 'active',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      {
        sessionId: 'plain-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Plain session',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const goalRow = rowFor('Goal session')!;
    // No PR badge is rendered, so the reservation must come from the goal
    // marker alone (reserveActionsWidth's `|| hasGoalMarker` arm).
    // 【訳】PR バッジは描画されないので、幅の確保はゴールマーカーだけから来なければならない
    // （reserveActionsWidth の `|| hasGoalMarker` 分岐）。
    expect(goalRow.querySelector('[class*="sessionPrBadge"]')).toBeNull();
    expect(
      goalRow.querySelector('[data-testid="session-goal-marker"]'),
    ).not.toBeNull();
    expect(
      goalRow.querySelector('[class*="sessionMetaSlotReserved"]'),
    ).not.toBeNull();

    // A goal-less, PR-less row reserves nothing.
    // 【訳】ゴールも PR も無い行は何も確保しない。
    expect(
      rowFor('Plain session')!.querySelector(
        '[class*="sessionMetaSlotReserved"]',
      ),
    ).toBeNull();
  });

  // 【補足】一時停止中のゴールは注意（attention）色で表示すること。
  it('paints the attention tone for a paused goal', async () => {
    active.sessions.push(
      goalSession({
        status: 'paused',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    const marker = rowFor('Goal session')!.querySelector(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker?.querySelector('svg')?.getAttribute('data-status')).toBe(
      'attention',
    );
  });

  // 【補足】完了したゴールやゴールの無いセッションにはマーカーを出さないこと。
  it('renders no marker for a completed goal or a goal-less session', async () => {
    active.sessions.push(
      goalSession({
        status: 'complete',
        objective: 'done',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      {
        sessionId: 'plain-session',
        workspaceCwd: '/tmp/project',
        displayName: 'Plain session',
      },
    );
    renderSidebar();
    await ensureWorkspaceExpanded('project');

    expect(
      rowFor('Goal session')!.querySelector(
        '[data-testid="session-goal-marker"]',
      ),
    ).toBeNull();
    expect(
      rowFor('Plain session')!.querySelector(
        '[data-testid="session-goal-marker"]',
      ),
    ).toBeNull();
    // The goal-only reservation above already pins the || hasGoalMarker arm
    // (a goal without a PR badge forces the reservation). This case adds the
    // completed-specific arm: dropping status !== 'complete' would reserve
    // the hover-actions slot on every completed row, shifting its icons left.
    // 【訳】上のゴールのみのケースが、すでに `|| hasGoalMarker` 分岐を固定している（PR バッジ無しの
    // ゴールで幅確保が強制される）。このケースは完了状態用の分岐を追加で固定する:
    // `status !== 'complete'` の条件を落とすと、完了したすべての行でホバー操作用の枠が確保され、
    // アイコンが左にずれてしまう。
    for (const name of ['Goal session', 'Plain session']) {
      expect(
        rowFor(name)!.querySelector('[class*="sessionMetaSlotReserved"]'),
      ).toBeNull();
    }
  });

  // 【補足】アーカイブ行のマーカーはクリックできない純粋な表示であること。
  it('renders the archived-row marker as a pure indicator', async () => {
    archived.sessions.push({
      ...goalSession({
        status: 'paused',
        objective: 'ship it',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }),
      isArchived: true,
    });
    renderSidebar();
    await openArchiveSettings();

    const marker = archivedSessionsTarget.querySelector<HTMLElement>(
      '[data-testid="session-goal-marker"]',
    );
    expect(marker).not.toBeNull();
    expect(marker!.tagName).toBe('SPAN');
    expect(marker!.querySelector('svg')!.getAttribute('data-status')).toBe(
      'attention',
    );
  });
});

// 【補足】行のステータスドット（1 つの表示枠）を複数の状態が取り合うときの優先順位を検証する。
// 優先度: バックグラウンド作業 > 未読（unread） > 実行中（active work）。
describe('WebShellSidebar status dot precedence', () => {
  const findRow = (name: string) =>
    Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((r) => r.textContent?.includes(name));

  // 【補足】バックグラウンド作業のドットが未読ドットより優先されること。
  it('lets the background dot own the slot over the unread dot', async () => {
    const session = {
      sessionId: 'bg-unread',
      workspaceCwd: '/tmp/project',
      displayName: 'BG unread',
      hasRunningBackgroundTasks: true,
    };
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('BG unread')?.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    // Control phase: prove the running→idle promotion actually marked the
    // row unread — with no background work the unread dot owns the slot.
    // 【訳】対照フェーズ: running→idle への遷移で実際に行が未読になったことを示す。
    // バックグラウンド作業が無ければ、未読ドットが枠を占める。
    active.sessions = [
      { ...session, hasActivePrompt: false, hasRunningBackgroundTasks: false },
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('BG unread')?.querySelector(
        '[data-web-shell-session-completed-unread]',
      ),
    ).not.toBeNull();
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    const bgRow = findRow('BG unread');
    expect(bgRow).toBeDefined();
    expect(
      bgRow!.querySelector('[data-web-shell-session-background-running]'),
    ).not.toBeNull();
    expect(
      bgRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    // The running dot's !completedUnread guard is defensive for the
    // render-before-effect transient; the unread-over-running leg is pinned
    // at hover level by the tooltip unread matrix, and the resume cleanup is
    // pinned directly below.
    // 【訳】実行中ドットの !completedUnread ガードは、エフェクト前に描画される過渡状態への防御。
    // 「未読が実行中に勝つ」側はツールチップの未読マトリクスでホバー単位で固定されており、
    // 再開時のクリア処理はすぐ下のテストで直接固定している。
  });

  // 【補足】未読ドットが実行中（active work）ドットより優先されること。
  it('lets the unread dot own the slot over the active-work dot', async () => {
    const unreadSession = {
      sessionId: 'unread-active',
      workspaceCwd: '/tmp/project',
      displayName: 'Unread active',
    };
    const controlSession = {
      sessionId: 'active-only',
      workspaceCwd: '/tmp/project',
      displayName: 'Active control',
      hasActivePrompt: false,
      activeWorkState: 'active' as const,
    };
    active.sessions = [
      { ...unreadSession, hasActivePrompt: true },
      controlSession,
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread active')?.querySelector(
        '[data-web-shell-session-running]',
      ),
    ).not.toBeNull();
    active.sessions = [
      {
        ...unreadSession,
        hasActivePrompt: false,
        activeWorkState: 'active' as const,
      },
      controlSession,
    ];
    renderSidebar();
    await act(async () => Promise.resolve());
    const unreadRow = findRow('Unread active');
    const controlRow = findRow('Active control');
    expect(unreadRow).toBeDefined();
    expect(controlRow).toBeDefined();
    // Control row proves activeWorkState='active' actually drives the
    // active-work dot in this render, so the null check below is non-vacuous.
    // 【訳】対照行で activeWorkState='active' がこの描画で実際に実行中ドットを出すことを示し、
    // 下の null チェックが空振り（vacuous）でないことを保証する。
    expect(
      controlRow!.querySelector('[data-web-shell-session-active-work]'),
    ).not.toBeNull();
    expect(
      unreadRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).not.toBeNull();
    expect(
      unreadRow!.querySelector('[data-web-shell-session-active-work]'),
    ).toBeNull();
  });

  // 【補足】完了して未読になったセッションが再び実行を始めたら、未読ドットを消すこと。
  it('clears the unread dot when a completed session starts running again', async () => {
    const session = {
      sessionId: 'unread-resume',
      workspaceCwd: '/tmp/project',
      displayName: 'Unread resume',
    };
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread resume')?.querySelector(
        '[data-web-shell-session-running]',
      ),
    ).not.toBeNull();
    // Control phase: prove the running→idle promotion marked the row unread.
    // 【訳】対照フェーズ: running→idle の遷移で行が未読になったことを示す。
    active.sessions = [{ ...session, hasActivePrompt: false }];
    renderSidebar();
    await act(async () => Promise.resolve());
    expect(
      findRow('Unread resume')?.querySelector(
        '[data-web-shell-session-completed-unread]',
      ),
    ).not.toBeNull();
    // Resume phase: once the session runs again, the tracker clears unread
    // and the running dot reclaims the slot.
    // 【訳】再開フェーズ: セッションが再び動き出すと、トラッカーが未読をクリアし、
    // 実行中ドットが枠を取り戻す。
    active.sessions = [{ ...session, hasActivePrompt: true }];
    renderSidebar();
    await act(async () => Promise.resolve());
    const resumedRow = findRow('Unread resume');
    expect(resumedRow).toBeDefined();
    expect(
      resumedRow!.querySelector('[data-web-shell-session-completed-unread]'),
    ).toBeNull();
    expect(
      resumedRow!.querySelector('[data-web-shell-session-running]'),
    ).not.toBeNull();
  });
});

// 【補足】設定画面のアーカイブ一覧パネルの操作（ソート、並び順、ページング）を検証する。
describe('WebShellSidebar archived panel controls', () => {
  // 【補足】アーカイブ取得では organized ビューを指定しない、ワークスペース順に並ぶ、ソート設定をサイドバーとは
  // 別に保存する、「Load more」でページ送りし失敗時は再試行できる、をまとめて確認する。
  it('omits organized view from archived queries, follows workspace order, persists sort independently, and paginates Load more', async () => {
    const projectSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'primary-1',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary Alpha',
        isArchived: true,
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-05T00:00:00Z',
      },
      {
        sessionId: 'primary-2',
        workspaceCwd: '/tmp/project',
        displayName: 'Primary Zulu',
        isArchived: true,
        createdAt: '2026-10-02T00:00:00Z',
        updatedAt: '2026-10-04T00:00:00Z',
      },
    ];
    const otherSessions: DaemonSessionSummary[] = [
      {
        sessionId: 'other-1',
        workspaceCwd: '/tmp/other',
        displayName: 'Other repo item',
        isArchived: true,
        createdAt: '2026-10-03T00:00:00Z',
        updatedAt: '2026-10-03T00:00:00Z',
      },
    ];
    connection.capabilities = {
      ...capabilities,
      features: [
        ...capabilities.features,
        'session_organization',
        'session_last_user_prompt_sort',
        'workspace_qualified_rest_core',
      ],
    };
    const hostScope = window.location.origin.replace(/\/+$/, '');
    window.localStorage.setItem(
      `qwen.web-shell.sidebar.workspace-order:${hostScope}`,
      JSON.stringify(['/tmp/other', '/tmp/project']),
    );
    window.localStorage.setItem(
      `web-shell:session-sort:${hostScope}`,
      'lastUserPromptAt',
    );
    archived.sessions = projectSessions;
    archived.nextCursor = 'cursor-page-2';
    useWorkspaceSessionCatalog(async (cwd, options) =>
      options?.archiveState === 'archived' && cwd === '/tmp/other'
        ? otherSessions
        : [],
    );
    let failCursorPage = true;
    workspace.client.listWorkspaceSessionsPage.mockImplementation(
      async (_cwd: string, options?: { cursor?: string }) => {
        if (options?.cursor === 'cursor-page-2') {
          if (failCursorPage) {
            failCursorPage = false;
            throw new Error('Page 2 failed');
          }
          return {
            sessions: [
              ...projectSessions,
              {
                sessionId: 'primary-3',
                workspaceCwd: '/tmp/project',
                displayName: 'Primary Beta',
                isArchived: true,
                createdAt: '2026-10-04T00:00:00Z',
                updatedAt: '2026-10-01T00:00:00Z',
              },
            ],
            nextCursor: undefined,
          };
        }
        return { sessions: [] };
      },
    );

    renderSidebar({
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    });
    await openArchiveSettings();

    const archivedCalls = useSessions.mock.calls.filter(
      ([options]) => options?.archiveState === 'archived',
    );
    expect(archivedCalls.length).toBeGreaterThan(0);
    for (const [options] of archivedCalls) {
      expect(options).not.toHaveProperty('view');
      expect(options).not.toHaveProperty('group');
    }

    const sectionLabels = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLElement>(
        'section[aria-label]',
      ),
    ).map((section) => section.getAttribute('aria-label'));
    expect(sectionLabels).toEqual(['Archived: other', 'Archived: project']);

    // Archived sort starts at Updated even when sidebar sort is Last question.
    // 【訳】サイドバーのソートが「Last question」でも、アーカイブのソートは「Updated」から始まる。
    const filterTrigger =
      archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
    await act(async () => {
      clickSidebarElement(filterTrigger, true);
      await Promise.resolve();
    });
    const alphabeticalItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent?.trim() === 'Alphabetical')!;
    await act(async () => {
      clickSidebarElement(alphabeticalItem, true);
      await Promise.resolve();
    });
    expect(
      window.localStorage.getItem(`web-shell:session-sort:${hostScope}`),
    ).toBe('lastUserPromptAt');
    expect(
      window.localStorage.getItem(
        `web-shell:archived-session-sort:${hostScope}`,
      ),
    ).toBe('alphabetical');

    // Load more fails once, shows error alert, and succeeds on retry.
    // 【訳】Load more は一度失敗してエラー表示を出し、再試行で成功する。
    const loadMoreBtn = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Load more')!;
    expect(loadMoreBtn).toBeDefined();
    await act(async () => {
      loadMoreBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(archivedSessionsTarget.textContent).toContain('Page 2 failed');

    const retryBtn = Array.from(
      archivedSessionsTarget.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Try again')!;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(archivedSessionsTarget.textContent).toContain('Primary Beta');

    const projectSection = archivedSessionsTarget.querySelector<HTMLElement>(
      'section[aria-label="Archived: project"]',
    )!;
    const orderedTitles = Array.from(
      projectSection.querySelectorAll('[data-web-shell-session-title]'),
    ).map((el) => el.textContent);
    expect(orderedTitles).toEqual([
      'Primary Alpha',
      'Primary Beta',
      'Primary Zulu',
    ]);
  });
});
