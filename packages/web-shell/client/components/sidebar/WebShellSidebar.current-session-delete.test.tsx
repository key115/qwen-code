/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import * as React from 'react';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import {
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiOwner,
} from '../../mcpAppHostContext';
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

// 【補足】このファイルの役割: サイドバー（WebShellSidebar）上でのセッションの削除・アーカイブ・複数選択の
// 振る舞いを検証する UI テスト。特に次の点を重点的に確認している。
// 1. 「現在開いているセッション」や実行中・バックグラウンド処理中のセッションは削除/アーカイブできないこと
//    （削除するとデーモン側の実行中ランタイムを止めてしまうため）。
// 2. 複数選択（selection モード）での一括アーカイブ・ピン留めと、失敗分を選択状態のまま残して再試行できること。
// 3. 複数ワークスペースで同じセッション ID が存在しても、「ワークスペース + ID」で区別して扱うこと。
// 4. スタンドアロン（ワークスペース外）セッションのアーカイブ表示や、MCP App の生成 UI 所有者
//    （McpAppGeneratedUiOwner）への削除通知との連携。
// デーモン接続・セッションカタログのフックは ../../test/sidebarHarness.ts の共通モックに差し替えている。

// 【補足】モジュールレベルで一度だけ作るモック一式。色の選択肢・ワークスペース内検索を有効にした構成。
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
// 【補足】一括アーカイブ API（archiveSessionsData）のモック。ワークスペースクライアントに後付けで生やし、
// 呼び出し引数（どのセッション ID を、requireIdle 付きでアーカイブしたか）を検証に使う。
const archiveSelections = vi.fn();
Object.assign(workspace.client, { archiveSessionsData: archiveSelections });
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

// 【補足】セッションカタログ（一覧取得）フックの差し替え。useSessionCatalogQuery は
// ワークスペースクライアントのモック（listWorkspaceSessions）から一覧を読む共通実装を使うため、
// テストごとに workspaceByCwd の戻り値を変えれば、別ワークスペースのセッション一覧を差し込める。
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

// 【補足】スタンドアロンセッション一覧（StandaloneRecents）を簡易な偽コンポーネントに差し替える。
// vi.hoisted() で作った値は vi.mock() のファクトリ（巻き上げ実行される）からも参照できる。
// standaloneArchiveFailure.current を true にすると、アーカイブ一覧の読み込み失敗（error: true）を親に通知する。
const standaloneArchiveFailure = vi.hoisted(() => ({ current: false }));
vi.mock('./StandaloneRecents', () => ({
  StandaloneRecents: ({
    archiveState,
    onStatusChange,
  }: {
    archiveState?: string;
    onStatusChange?: (status: {
      count: number;
      loading: boolean;
      error: boolean;
    }) => void;
  }) => {
    React.useEffect(() => {
      onStatusChange?.({
        count: 0,
        loading: false,
        error: archiveState === 'archived' && standaloneArchiveFailure.current,
      });
    }, [archiveState, onStatusChange]);
    return archiveState === 'archived' ? (
      <span data-testid="standalone-archive">Standalone archive</span>
    ) : null;
  },
}));

// 【補足】vi.mock() 登録後にトップレベル await で動的 import し、テスト対象がモックを使うようにする。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;
let archivedSessionsTarget: HTMLDivElement;
let generatedUiOwner: McpAppGeneratedUiOwner | undefined;
// 【補足】workspaceByCwd の既定のモック実装を退避しておき、テストで差し替えた後に元へ戻せるようにする。
// 末尾の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション（実行時の検査はない）。
const defaultWorkspaceByCwd =
  workspace.client.workspaceByCwd.getMockImplementation()!;

// 【補足】サイドバーを描画するヘルパー。テストごとに必要な props だけ渡せるようにしている。
// React.Profiler の onRender はコミット（描画確定）のたびに呼ばれるので、onCommit で描画回数を数えられる。
// McpAppGeneratedUiOwnerContext.Provider で MCP App の生成 UI 所有者を注入し、削除時の連携を検証可能にする。
function renderSidebar(
  props: {
    onError?: (error: unknown, message?: string) => void;
    onSessionsDeleted?: (sessionIds: string[]) => void;
    currentSessionActive?: boolean;
    managedWorkspaces?: React.ReactNode;
    sessionContent?: React.ReactNode;
    managedArchivedSessions?: React.ComponentProps<
      typeof WebShellSidebar
    >['managedArchivedSessions'];
    archivedSessionsTarget?: HTMLElement | null;
    onSearchQueryChange?: (query: string) => void;
    onLoadStandaloneSession?: (sessionId: string) => void;
    onStandaloneNotice?: (message: string) => void;
    onCommit?: () => void;
    lockedWorkspaceCwd?: string;
    workspaces?: React.ComponentProps<typeof WebShellSidebar>['workspaces'];
  } = {},
): void {
  const onError = props.onError ?? (() => {});
  act(() => {
    root.render(
      <React.Profiler id="sidebar" onRender={() => props.onCommit?.()}>
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <WebShellSidebar
              archivedSessionsTarget={props.archivedSessionsTarget}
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
              onSessionsDeleted={props.onSessionsDeleted}
              currentSessionActive={props.currentSessionActive}
              managedWorkspaces={props.managedWorkspaces}
              sessionContent={props.sessionContent}
              managedArchivedSessions={props.managedArchivedSessions}
              onSearchQueryChange={props.onSearchQueryChange}
              onLoadStandaloneSession={props.onLoadStandaloneSession}
              onStandaloneNotice={props.onStandaloneNotice}
              lockedWorkspaceCwd={props.lockedWorkspaceCwd}
              workspaces={props.workspaces}
              // Surface delete as an inline hover button so the row's disabled
              // state is directly assertable without opening the dropdown.
              // 削除をホバー時のインラインボタンとして出し、ドロップダウンを開かずに行の無効化状態を
              // 直接検証できるようにする。
              sessionActions={{ inlineItems: ['delete'] }}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      </React.Profiler>,
    );
  });
}

// 【補足】表示名が一致するセッションタイトル要素から親方向へ DOM をたどり、最初に見つかった
// aria-label="Delete" のボタン（その行の削除ボタン）を返す。見つからなければ例外でテストを失敗させる。
function findSessionDeleteButton(displayName: string): HTMLButtonElement {
  const titles = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  ).filter((node) => node.textContent === displayName);
  expect(titles.length).toBeGreaterThan(0);
  for (const title of titles) {
    let node: HTMLElement | null = title as HTMLElement;
    while (node) {
      const button = node.querySelector<HTMLButtonElement>(
        'button[aria-label="Delete"]',
      );
      if (button) return button;
      node = node.parentElement;
    }
  }
  throw new Error(`No delete button found for ${displayName}`);
}

// The delete confirmation renders through a radix portal (document.body when
// no WebShellPortalRoot provider is mounted), not inside the sidebar root.
// 削除確認ダイアログは Radix のポータル（WebShellPortalRoot が無いときは document.body）に描画され、
// サイドバーのルート要素の中には入らない。そのため document.body 全体から "Delete" ボタンを探す。
function confirmDeleteButton(): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find(
    (button) => button.textContent === 'Delete',
  );
}

// 【補足】MCP App の生成 UI 所有者（McpAppGeneratedUiOwner）のテスト用オブジェクトを作る。
// captureSessionDeletion は、セッション削除の前に所有者へ通知・確認するためのフックで、テストから注入する。
function deletionOwner(
  captureSessionDeletion: McpAppGeneratedUiOwner['captureSessionDeletion'],
): McpAppGeneratedUiOwner {
  return {
    scopeId: 'sidebar-owner',
    workspaceCwd: '/tmp/project',
    subscribeInvalidation: () => () => {},
    invalidate: vi.fn(),
    captureSessionDeletion,
  };
}

// 【補足】「プライマリ /tmp/project とセカンダリ /tmp/other の両ワークスペースに、同じセッション ID 'same'
// のセッションがある」状況を作るヘルパー。
// 1. 複数ワークスペース対応の機能フラグを接続 capabilities に設定する
// 2. プライマリの一覧に 'Primary same ID'、セカンダリの一覧（workspaceByCwd 経由）に 'Secondary same ID' を置く
// 3. セカンダリ側の削除 API（deleteSessionsData）のモックと、サイドバーに渡す props を返す
// locked=true のときは lockedWorkspaceCwd でセカンダリにワークスペースを固定する。
function secondaryDeletion(
  locked: boolean,
  secondaryOverrides: Partial<DaemonSessionSummary> = {},
) {
  connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['multi_workspace_sessions', 'workspace_qualified_rest_core'],
  };
  workspace.capabilities = connection.capabilities;
  active.sessions = [makeSession('same', { displayName: 'Primary same ID' })];
  active.data = active.sessions;
  const secondary = makeSession('same', {
    workspaceCwd: '/tmp/other',
    displayName: 'Secondary same ID',
    ...secondaryOverrides,
  });
  const deleteSessionsData = vi.fn().mockResolvedValue({
    removed: ['same'],
    notFound: [],
    errors: [],
  });
  workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...defaultWorkspaceByCwd(cwd),
    archiveSessionsData: archiveSelections,
    listWorkspaceSessions: vi.fn().mockResolvedValue([secondary]),
    deleteSessionsData,
  }));
  return {
    deleteSessionsData,
    props: {
      lockedWorkspaceCwd: locked ? '/tmp/other' : undefined,
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'secondary', cwd: '/tmp/other', primary: false, trusted: true },
      ],
    },
  };
}

// 【補足】ワークスペース一覧の中から "other" を含む折りたたみボタンを探し、閉じていれば開く。
// セカンダリワークスペースのセッション行を DOM に出すために使う。
async function expandSecondaryWorkspace(): Promise<void> {
  await flushSidebar();
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'),
  ).find((candidate) => candidate.textContent?.includes('other'));
  expect(button).toBeDefined();
  if (button!.getAttribute('aria-expanded') !== 'true') {
    act(() => click(button!));
  }
  await flushSidebar();
}

// 【補足】モックはモジュールレベルで共有されているため、各テスト前に接続状態・一覧・モック関数を
// 初期状態へ戻す。archiveSelections は既定で「渡した ID をすべてアーカイブ成功」と返す。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container.appendChild(document.createElement('div')));
  archivedSessionsTarget = container.appendChild(document.createElement('div'));
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = undefined;
  workspace.capabilities = undefined;
  workspace.client.workspaceByCwd
    .mockReset()
    .mockImplementation(defaultWorkspaceByCwd);
  generatedUiOwner = undefined;
  archiveSelections.mockReset().mockImplementation(async (ids: string[]) => ({
    archived: ids,
    alreadyArchived: [],
    notFound: [],
    errors: [],
  }));
  workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
    ...defaultWorkspaceByCwd(cwd),
    archiveSessionsData: archiveSelections,
  }));
  active.sessions = [];
  active.data = active.sessions;
  active.deleteSession.mockClear();
  active.deleteSession.mockResolvedValue(true);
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
});

// 【補足】セッションの複数選択モード（チェックボックスで選んで一括操作）の検証。
describe('sidebar session selection', () => {
  // 【補足】以下は DOM から要素を探す小さなヘルパー。見つからなければ expect で即失敗させる。
  function button(label: string): HTMLButtonElement {
    const result = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    );
    expect(result).not.toBeNull();
    return result!;
  }

  function selection(name: string): HTMLElement {
    const result = container.querySelector<HTMLElement>(
      `[role="checkbox"][aria-label="Select ${name}"]`,
    );
    expect(result).not.toBeNull();
    return result!;
  }

  function action(label: string): HTMLButtonElement {
    const result = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(result).toBeDefined();
    return result!;
  }

  // 【補足】アーカイブ機能（session_archive）と「アイドル時のみアーカイブ」保証（session_archive_idle_guard）
  // を有効にし、2 つのセッションを置いて描画したうえで、"Select sessions" ボタンで選択モードに入る。
  async function enterSelection(): Promise<void> {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        ...(connection.capabilities?.features ?? []),
        'session_archive',
        'session_archive_idle_guard',
      ],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [
      makeSession('first', { displayName: 'First session' }),
      makeSession('second', { displayName: 'Second session' }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));
  }

  // 【補足】表示オプションメニュー →「Workspace」サブメニュー（右矢印キーで開く）→ 指定ラベルの項目、
  // の順にクリックしてワークスペースの絞り込みを切り替える。メニューはポータルに描画されるため document.body から探す。
  async function selectWorkspaceFilter(label: string): Promise<void> {
    await act(async () => click(button('Display options'), true));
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
    await flushSidebar();
  }

  // 【補足】選択中にワークスペースの絞り込みを変えると、選択モードが解除されアーカイブも実行されないこと。
  // 画面に見えなくなったセッションを選んだまま一括操作してしまう事故を防ぐ。
  it('clears the selection when the workspace filter changes', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    const archive = action('Archive');
    const workspaceCatalog = [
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
    ];
    connection.capabilities = {
      ...connection.capabilities!,
      workspaces: workspaceCatalog,
    };
    workspace.capabilities = connection.capabilities;
    renderSidebar({ workspaces: workspaceCatalog });
    await flushSidebar();
    await selectWorkspaceFilter('other');
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(archive.isConnected).toBe(false);
    expect(archiveSelections).not.toHaveBeenCalled();
  });

  // 【補足】選択数の表示（"2 sessions selected" など）が正しく、選択クリックでセッションを開かない
  // （loadSession が呼ばれない）こと、選択モード終了で選択がクリアされることを確認する。
  it('counts selected sessions without navigating and clears them on exit', async () => {
    await enterSelection();
    expect(action('Pin').disabled).toBe(true);
    expect(action('Archive').disabled).toBe(true);
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    expect(container.textContent).toContain('2 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );
    act(() => click(selection('First session')));
    expect(container.textContent).toContain('1 session selected');
    expect(loadSession).not.toHaveBeenCalled();
    act(() => click(button('Exit selection')));
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
  });

  // 【補足】選択モードの切り替えボタンは aria-pressed で状態を示し、オフにすると選択もクリアされること。
  it('keeps the selection toggle visible and clears selection when toggled off', async () => {
    await enterSelection();
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe('true');
    act(() => click(selection('First session')));
    act(() => click(button('Select sessions')));
    expect(button('Select sessions').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  // 【補足】Escape キーで選択モードを抜けられること（キーボード操作のアクセシビリティ）。
  it('exits selection with Escape', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => {
      selection('First session').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(button('Select sessions')).toBeDefined();
  });

  // 【補足】一括アーカイブは確認ダイアログなしで即実行され、各セッションごとに requireIdle: true
  // （アイドルなときだけアーカイブせよ、というデーモンへの条件）付きで API を呼ぶこと。削除は呼ばれないこと。
  it('archives selected sessions immediately without confirmation or deletion', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(archiveSelections).toHaveBeenCalledWith(['first'], {
      requireIdle: true,
    });
    expect(archiveSelections).toHaveBeenCalledWith(['second'], {
      requireIdle: true,
    });
    expect(active.deleteSession).not.toHaveBeenCalled();
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });

  // 【補足】一部のアーカイブが失敗したら、成功分は選択から外し、失敗分だけ選択状態に残して再試行できること。
  it('keeps unsuccessful archives selected for retry', async () => {
    archiveSelections.mockImplementation(async ([id]: string[]) => {
      if (id === 'second') throw new Error('Archive failed');
      return { archived: [id], alreadyArchived: [], notFound: [], errors: [] };
    });
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(container.textContent).toContain('1 session selected');
  });

  // 【補足】API が例外を投げなくても、結果の notFound に入っている（実際にはアーカイブされていない）
  // セッションは成功扱いにせず選択状態に残すこと。
  it('keeps missing sessions selected rather than reporting archive success', async () => {
    archiveSelections.mockResolvedValue({
      archived: [],
      alreadyArchived: [],
      notFound: ['first'],
      errors: [],
    });
    await enterSelection();
    act(() => click(selection('First session')));
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  // 【補足】現在開いているセッション（connection.sessionId）は、アイドルであってもアーカイブボタンを無効にすること。
  it('does not archive the current session even when idle', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    connection.sessionId = 'first';
    await enterSelection();
    act(() => click(selection('First session')));
    expect(container.textContent).toContain('1 session selected');
    expect(action('Archive').disabled).toBe(true);
    expect(archiveSelections).not.toHaveBeenCalled();
  });

  // 【補足】デーモンが session_archive_idle_guard 機能を持たない（古いデーモン）場合は、実行中のセッションを
  // 誤ってアーカイブする危険があるため一括アーカイブを無効にすること。
  it('disables bulk archive when the daemon cannot guarantee idle-only archive', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    connection.capabilities!.features = ['session_archive'];
    renderSidebar();
    await flushSidebar();
    expect(action('Archive').disabled).toBe(true);
    expect(archiveSelections).not.toHaveBeenCalled();
  });

  // 【補足】一括ピン留めでも、失敗したセッションだけ選択に残ること（成功分は外れる）。
  it('retains failed pins while preserving successful pins', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    workspaceActions.updateSessionOrganization
      .mockReset()
      .mockImplementation(async (id: string) => {
        if (id === 'second') throw new Error('Pin failed');
        return {};
      });
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(selection('Second session')));
    await act(async () => click(action('Pin')));
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('1 session selected');
    expect(selection('Second session').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  // 【補足】すでにピン留め済みのセッションだけを選んだときは Pin ボタンが無効。未ピンのものを混ぜると有効になり、
  // 実行時は未ピンのものだけ isPinned: true で更新する（ピン済みのものをトグルで外してしまわない）こと。
  it('pins unpinned selections without toggling already pinned sessions off', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_organization'],
    };
    workspace.capabilities = connection.capabilities;
    workspaceActions.updateSessionOrganization.mockReset();
    workspaceActions.updateSessionOrganization.mockResolvedValue({});
    pinned.sessions = [
      makeSession('pinned', { displayName: 'Already pinned', isPinned: true }),
    ];
    pinned.data = pinned.sessions;
    await enterSelection();
    act(() => click(selection('Already pinned')));
    expect(action('Pin').disabled).toBe(true);
    act(() => click(selection('First session')));
    expect(action('Pin').disabled).toBe(false);
    await act(async () => click(action('Pin')));
    await flushSidebar();
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledTimes(1);
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'first',
      { isPinned: true },
    );
  });

  it('grades "current" by workspace-qualified identity, not session id', async () => {
    // The dialog compares session ids; the sidebar must not. A same-id row in
    // another workspace is not the runtime this client would tear down, so a
    // turn there does not block its Delete.
    // 確認ダイアログはセッション ID で比較するが、サイドバーはそうしてはならない。別ワークスペースにある
    // 同じ ID の行は、このクライアントが停止させることになるランタイムではないので、そこでターンが
    // 実行中でも Delete はブロックされない。
    const { props } = secondaryDeletion(false, { hasActivePrompt: true });
    // Both rows run a turn, so only the notion of "current" separates them.
    // 両方の行でターンが実行中なので、両者を区別するのは「現在のセッションかどうか」だけになる。
    active.sessions = [
      makeSession('same', {
        displayName: 'Primary same ID',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'same';
    connection.workspaceCwd = '/tmp/project';
    renderSidebar(props);
    await expandSecondaryWorkspace();
    expect(findSessionDeleteButton('Primary same ID').disabled).toBe(true);
    const secondary = findSessionDeleteButton('Secondary same ID');
    expect(secondary.disabled).toBe(false);
    // The eligibility check must agree with the button: clicking it has to
    // reach the confirmation, not be swallowed by an id-based "current".
    // 削除可否のチェックもボタンの状態と一致していなければならない。クリックしたら確認ダイアログに
    // 到達すべきで、ID ベースの「現在のセッション」判定に握りつぶされてはいけない。
    act(() => click(secondary));
    await flushSidebar();
    expect(confirmDeleteButton()).toBeDefined();
  });

  it('blocks a same-id row in another workspace once it has background work', async () => {
    // Background work blocks any row, so the identity distinction above must
    // not turn into a blanket exemption for other workspaces.
    // バックグラウンド処理はどの行の削除もブロックする。上のテストの「ワークスペースで区別する」扱いが、
    // 他ワークスペースならすべて削除可という一律の免除になってはいけない。
    const { props } = secondaryDeletion(false, {
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    connection.sessionId = 'same';
    connection.workspaceCwd = '/tmp/project';
    renderSidebar(props);
    await expandSecondaryWorkspace();
    const secondary = findSessionDeleteButton('Secondary same ID');
    expect(secondary.disabled).toBe(true);
    expect(secondary.getAttribute('title')).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
  });

  // 【補足】同じ ID でもワークスペースが異なれば別のセッションとして選択され（片方を選んでももう片方は未選択）、
  // アーカイブ時はそれぞれのワークスペースのクライアント（workspaceByCwd('/tmp/other') など）経由で呼ばれること。
  it('keeps matching session IDs in different workspaces separate', async () => {
    const { props } = secondaryDeletion(false);
    connection.capabilities!.features.push(
      'session_archive',
      'session_archive_idle_guard',
    );
    renderSidebar(props);
    await expandSecondaryWorkspace();
    act(() => click(button('Select sessions')));
    act(() => click(selection('Primary same ID')));
    expect(selection('Secondary same ID').getAttribute('aria-checked')).toBe(
      'false',
    );
    act(() => click(selection('Secondary same ID')));
    expect(container.textContent).toContain('2 sessions selected');
    await act(async () => click(action('Archive')));
    await flushSidebar();
    expect(archiveSelections).toHaveBeenCalledTimes(2);
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith('/tmp/other');
  });

  // 【補足】選択時はアイドルだったセッションが後から実行中になったら、アーカイブボタンを無効にすること。
  // 一覧の再描画（renderSidebar の再呼び出し）で最新の状態が選択側にも反映されることを確認している。
  it('disables archiving when a selected idle session starts running', async () => {
    await enterSelection();
    act(() => click(selection('First session')));
    expect(action('Archive').disabled).toBe(false);
    active.sessions = active.sessions.map((session) =>
      session.sessionId === 'first'
        ? { ...session, hasActivePrompt: true }
        : session,
    );
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(action('Archive').disabled).toBe(true);
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('tracks background work starting and finishing in a selected idle session', async () => {
    // The toolbar reads the selection's own copy, so the refresh contract has
    // to carry the background flag in both directions — a monitor grades idle
    // and would otherwise be archived with its work still running.
    // ツールバーは選択側が保持するセッションのコピーを読むため、一覧の更新でバックグラウンド処理フラグが
    // 立つ方向・下りる方向の両方とも反映されなければならない。そうでないと、activeWorkState が idle の
    // モニター型セッションが、処理を走らせたままアーカイブされてしまう。
    await enterSelection();
    act(() => click(selection('First session')));
    expect(action('Archive').disabled).toBe(false);
    const setBackground = async (running: boolean) => {
      active.sessions = active.sessions.map((session) =>
        session.sessionId === 'first'
          ? {
              ...session,
              hasRunningBackgroundTasks: running,
              activeWorkState: 'idle' as const,
            }
          : session,
      );
      active.data = active.sessions;
      renderSidebar();
      await flushSidebar();
    };
    await setBackground(true);
    expect(action('Archive').disabled).toBe(true);
    await setBackground(false);
    expect(action('Archive').disabled).toBe(false);
  });

  // 【補足】アーカイブ処理中（Promise 未解決）にセッション表示内容（sessionContent）が差し替わった場合、
  // その後でアーカイブが失敗しても、古い選択を復元しないこと。
  // 1. archiveSelections を「reject 関数を外に持ち出した未解決 Promise」にして処理中の状態を作る
  // 2. 別の内容に差し替えて描画 → reject で失敗させる → 元の内容で再描画
  // 3. 選択モードに入り直すと 0 件選択であることを確認する
  it('does not restore failed selections after changing session content during archiving', async () => {
    let rejectArchive!: (reason: Error) => void;
    archiveSelections.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectArchive = reject;
        }),
    );
    await enterSelection();
    act(() => click(selection('First session')));
    act(() => click(action('Archive')));
    renderSidebar({ sessionContent: <div>Replacement sessions</div> });
    await act(async () => rejectArchive(new Error('Archive failed')));
    await flushSidebar();
    renderSidebar();
    await flushSidebar();
    act(() => click(button('Select sessions')));
    expect(container.textContent).toContain('0 sessions selected');
    expect(selection('First session').getAttribute('aria-checked')).toBe(
      'false',
    );
  });
});

// 【補足】アーカイブ一覧の絞り込みで「Channels」を選ぶと、スタンドアロンセッションのアーカイブ表示と、
// その読み込み失敗表示（"Failed to load"）が除外されることを確認する。
// archivedSessionsTarget は、アーカイブ一覧をサイドバー外の DOM 要素へ描画させるための描画先。
it('excludes standalone archives and their errors from the Channels archive filter', async () => {
  connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['session_source_metadata'],
  };
  workspace.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  };
  standaloneArchiveFailure.current = true;
  renderSidebar({
    archivedSessionsTarget,
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  });
  await flushSidebar();
  expect(
    archivedSessionsTarget.querySelector('[data-testid="standalone-archive"]'),
  ).not.toBeNull();
  expect(archivedSessionsTarget.textContent).toContain('Failed to load');
  const trigger = archivedSessionsTarget.querySelector<HTMLButtonElement>(
    'button[aria-label="Filter and sort archived conversations"]',
  )!;
  expect(trigger).not.toBeNull();
  // 【補足】アーカイブ一覧の「絞り込みと並べ替え」メニューを開き、指定ラベルのラジオ項目を選ぶヘルパー。
  const selectArchivedOption = async (label: string) => {
    await act(async () => {
      click(trigger, true);
      await flushSidebar();
    });
    const item = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((candidate) => candidate.textContent?.trim() === label)!;
    expect(item).toBeDefined();
    await act(async () => {
      click(item, true);
      await flushSidebar();
    });
  };
  await selectArchivedOption('Channels');
  expect(
    archivedSessionsTarget.querySelector('[data-testid="standalone-archive"]'),
  ).toBeNull();
  expect(archivedSessionsTarget.textContent).not.toContain('Failed to load');
  expect(archivedSessionsTarget.textContent).toContain('No archived sessions.');
  // 【補足】後半: 読み込み失敗を解消してから「Tasks」に切り替えたとき、最初のコミット（描画確定）の時点で
  // 古い "Failed to load" が一瞬でも残っていないことを、Profiler で記録した描画ごとのテキストで確認する。
  standaloneArchiveFailure.current = false;
  const commits: string[] = [];
  renderSidebar({
    archivedSessionsTarget,
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
    onCommit: () => commits.push(archivedSessionsTarget.textContent ?? ''),
  });
  commits.length = 0;
  await selectArchivedOption('Tasks');
  expect(commits[0]).not.toContain('Failed to load');
});

// 【補足】一度アーカイブ一覧で読み込みエラーを出した後、描画先を外して（設定画面を閉じた状態に相当）から
// 再度開いたとき、最初のコミット時点で前回のエラー表示が残っていないこと（ちらつき防止）を確認する。
it('clears a previous standalone archive error before the next visit commits', async () => {
  workspace.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: ['standalone_sessions_v1'],
  };
  const standaloneProps = {
    onLoadStandaloneSession: vi.fn(),
    onStandaloneNotice: vi.fn(),
  };
  standaloneArchiveFailure.current = true;
  renderSidebar({ ...standaloneProps, archivedSessionsTarget });
  await flushSidebar();
  expect(archivedSessionsTarget.textContent).toContain('Failed to load');
  renderSidebar(standaloneProps);
  standaloneArchiveFailure.current = false;
  const commits: string[] = [];
  renderSidebar({
    ...standaloneProps,
    archivedSessionsTarget,
    onCommit: () => commits.push(archivedSessionsTarget.textContent ?? ''),
  });
  expect(commits.length).toBeGreaterThan(0);
  expect(commits[0]).not.toContain('Failed to load');
});

// 【補足】表示名が空のセッションは、セッション ID ではなく "Untitled session" と表示されること。
it('renders the untitled label instead of an id for a nameless session', async () => {
  active.sessions = [makeSession('nameless', { displayName: '' })];
  active.data = active.sessions;
  renderSidebar();
  await flushSidebar();

  const titles = Array.from(
    container.querySelectorAll('[data-web-shell-session-title]'),
  );
  expect(titles.some((node) => node.textContent === 'Untitled session')).toBe(
    true,
  );
  expect(titles.some((node) => node.textContent === 'nameless')).toBe(false);
});

// 【補足】Issue #12619 関連: 現在開いているセッションの削除可否と、Managed（クラウド側の管理ワークスペース）
// 表示と Local（デーモン側）表示が共存するときのサイドバーの振る舞いを検証する。
// managedWorkspaces / managedArchivedSessions はホスト側から差し込まれる Managed 用の React 要素。
describe('WebShellSidebar current-session delete (issue #12619)', () => {
  // 【補足】ローカルのワークスペース一覧を折りたたんだ状態（localStorage に保存）でも、
  // Managed のナビゲーションは hidden 要素の中に入らず表示されたままであること。
  it('keeps Managed navigation visible when local Workspaces are collapsed', async () => {
    window.localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:projects',
      'false',
    );
    renderSidebar({
      managedWorkspaces: (
        <nav data-testid="managed-navigation">Managed sessions</nav>
      ),
    });
    await flushSidebar();

    const managedNavigation = container.querySelector(
      '[data-testid="managed-navigation"]',
    );
    expect(managedNavigation).not.toBeNull();
    expect(managedNavigation?.closest('[hidden]')).toBeNull();
  });

  // 【補足】アーカイブ一覧は archivedSessionsTarget（設定画面側の描画先）にだけ描画され、サイドバー本体には出ないこと。
  // 絞り込みで Local / Cloud を切り替えるとそれぞれのアーカイブだけが表示され、描画先を null にすると何も残らないこと。
  it('renders Managed and Local archives only in the settings target', async () => {
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_archive'],
    };
    archived.sessions = [
      makeSession('local-archive', { displayName: 'Local archive' }),
    ];
    archived.data = archived.sessions;
    renderSidebar({
      managedWorkspaces: <div>Managed workspace</div>,
      managedArchivedSessions: {
        content: <div data-managed-archive>Managed archive</div>,
        count: 1,
        loading: false,
        error: false,
      },
    });
    await flushSidebar();
    expect(container.querySelector('[data-managed-archive]')).toBeNull();
    const archiveProps = {
      archivedSessionsTarget,
      managedWorkspaces: <div>Managed workspace</div>,
      managedArchivedSessions: {
        content: <div data-managed-archive>Managed archive</div>,
        count: 1,
        loading: false,
        error: false,
      },
    };
    renderSidebar(archiveProps);
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toContain('Managed archive');
    expect(archivedSessionsTarget.textContent).toContain('Local archive');
    expect(container.textContent).toContain('Managed workspace');

    const switchOrigin = async (label: string) => {
      const trigger = archivedSessionsTarget.querySelector<HTMLButtonElement>(
        'button[aria-label="Filter and sort archived conversations"]',
      )!;
      await act(async () => {
        click(trigger, true);
        await flushSidebar();
      });
      const item = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((candidate) => candidate.textContent?.trim() === label)!;
      expect(item).toBeDefined();
      await act(async () => {
        click(item, true);
        await flushSidebar();
      });
    };

    await switchOrigin('Local');
    expect(archivedSessionsTarget.textContent).toContain('Local archive');
    expect(archivedSessionsTarget.textContent).not.toContain('Managed archive');

    await switchOrigin('Cloud');
    expect(archivedSessionsTarget.textContent).toContain('Managed archive');
    expect(archivedSessionsTarget.textContent).not.toContain('Local archive');

    renderSidebar({ ...archiveProps, archivedSessionsTarget: null });
    await flushSidebar();
    expect(archivedSessionsTarget.textContent).toBe('');
  });

  // 【補足】Managed がある場合でも「New session」ボタンの文言は変わらず、デーモン側のワークスペースには
  // "Local" のラベルが付いて区別できること。
  it('keeps New task plain and labels daemon workspaces when Managed is available', async () => {
    renderSidebar({
      currentSessionActive: false,
      managedWorkspaces: <div>Managed workspace</div>,
    });
    await flushSidebar();
    const newTask = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    )!;
    expect(newTask.textContent).toBe('New session');
    expect(
      [...container.querySelectorAll('button')].some(
        (item) =>
          item.textContent?.includes('project') &&
          item.textContent.includes('Local'),
      ),
    ).toBe(true);
    renderSidebar({
      currentSessionActive: true,
      managedWorkspaces: <div>Managed workspace</div>,
    });
    await flushSidebar();
    expect(newTask.textContent).toBe('New session');
  });
  // 【補足】Managed のワークスペースを表示中（currentSessionActive=false）は、ローカルの現在セッション行を
  // 選択中（aria-current="page"）として扱わない。ローカル表示に戻ると（true）選択中になること。
  it('keeps Local history beside Managed workspace content without selecting the hidden Local conversation', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    renderSidebar({
      currentSessionActive: false,
      managedWorkspaces: <div data-managed-workspaces>Managed workspace</div>,
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-managed-workspaces]')?.textContent,
    ).toBe('Managed workspace');
    expect(
      container.querySelector('[data-web-shell-session-title]')?.textContent,
    ).toBe('Current session');
    const localRow = container
      .querySelector('[data-web-shell-session-title]')!
      .closest('[role="button"]')!;
    expect(localRow.getAttribute('aria-current')).toBeNull();
    renderSidebar({ currentSessionActive: true });
    await flushSidebar();
    expect(localRow.getAttribute('aria-current')).toBe('page');
  });

  // 【補足】Managed 表示中でも、実行中のローカル現在セッションは引き続き「このクライアントが接続中」として
  // 削除を無効にすること（画面が Managed に切り替わっただけで削除できてしまわないように）。
  it('keeps mutation ownership for a running Local session while Managed is selected', async () => {
    active.sessions = [
      makeSession('session-current', {
        displayName: 'Current session',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    renderSidebar({ currentSessionActive: false });
    await flushSidebar();
    expect(findSessionDeleteButton('Current session').disabled).toBe(true);
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('gates the attached session row Delete on background work alone', async () => {
    // Paired with the idle case so this cannot pass by blocking every attached
    // session: #12619 keeps it deletable once nothing runs.
    // アイドルのケースと対にすることで、「接続中のセッションをすべてブロックする」実装でも通ってしまう
    // ことを防ぐ。#12619 では、何も実行していなければ削除可能のままにする。
    const renderCurrent = async (overrides: Partial<DaemonSessionSummary>) => {
      active.sessions = [
        makeSession('session-current', {
          displayName: 'Current session',
          ...overrides,
        }),
      ];
      active.data = active.sessions;
      connection.sessionId = 'session-current';
      renderSidebar({ currentSessionActive: false });
      await flushSidebar();
    };
    await renderCurrent({ activeWorkState: 'idle' });
    expect(findSessionDeleteButton('Current session').disabled).toBe(false);
    await renderCurrent({
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    const busy = findSessionDeleteButton('Current session');
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('title')).toBe(
      'The current session is running and cannot be deleted',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  it('gates a non-attached row Delete on background work too', async () => {
    // The delete route has no idle guard, so a background-only row that is not
    // the attached session would otherwise kill work it advertises — while the
    // Session Overview card already refuses the same session.
    // 削除 API にはアイドル確認（idle guard）が無いため、接続中でない行でもバックグラウンド処理だけが動いている
    // 場合は削除を止めないと、表示上は実行中と示している処理を殺してしまう。Session Overview の
    // カードでは同じセッションの削除をすでに拒否しているので、サイドバーも揃える。
    const renderOther = async (overrides: Partial<DaemonSessionSummary>) => {
      active.sessions = [
        makeSession('other-session', {
          displayName: 'Other session',
          ...overrides,
        }),
      ];
      active.data = active.sessions;
      connection.sessionId = 'session-current';
      renderSidebar({ currentSessionActive: false });
      await flushSidebar();
    };
    await renderOther({ activeWorkState: 'idle' });
    expect(findSessionDeleteButton('Other session').disabled).toBe(false);
    await renderOther({
      hasRunningBackgroundTasks: true,
      activeWorkState: 'idle',
    });
    const busy = findSessionDeleteButton('Other session');
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('title')).toBe(
      'A session with background work cannot be deleted; deleting would stop it',
    );
    expect(active.deleteSession).not.toHaveBeenCalled();
  });

  // 【補足】セッション検索ダイアログに入力した文字列が onSearchQueryChange 経由でホスト（Managed 側の
  // ナビゲーション）にも共有され、Escape で閉じると空文字にリセットされること。
  it('shares dialog search text with Managed navigation and resets it on close', async () => {
    const onSearchQueryChange = vi.fn();
    renderSidebar({
      managedWorkspaces: <div data-managed-workspaces />,
      onSearchQueryChange,
    });
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    expect(input).not.toBeNull();
    // 【補足】React が管理する input に値を入れるには、HTMLInputElement.prototype の value セッターを
    // 直接呼んでから input イベントを発火させる必要がある（input.value = ... だと React が変更を検知しない）。
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  // 【補足】検索中にサイドバー自体を折りたたむなど、ダイアログを経由せずに検索が閉じた場合でも、
  // ホストへ空の検索文字列を通知すること（ホスト側に古い絞り込みが残らないように）。
  // collapsed を実際に切り替えられるよう、useState を持つ小さなホストコンポーネント CollapsibleHost で包んでいる。
  it('clears the host query when search closes without the dialog', async () => {
    const onSearchQueryChange = vi.fn();

    function CollapsibleHost() {
      const [collapsed, setCollapsed] = React.useState(false);
      return (
        <I18nProvider language="en">
          <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
            <WebShellSidebar
              archivedSessionsTarget={null}
              collapsed={collapsed}
              onCollapsedChange={setCollapsed}
              onOpenSettings={() => {}}
              onOpenDaemonStatus={() => {}}
              onOpenScheduledTasks={() => {}}
              onOpenGoals={() => {}}
              onOpenSessions={() => {}}
              onOpenSplitView={() => {}}
              onNewSession={() => false}
              onLoadSession={loadSession}
              onError={() => {}}
              onSearchQueryChange={onSearchQueryChange}
              sessionActions={{ inlineItems: ['delete'] }}
            />
          </McpAppGeneratedUiOwnerContext.Provider>
        </I18nProvider>
      );
    }

    act(() => root.render(<CollapsibleHost />));
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');

    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-sidebar-collapse]',
        )!,
      ),
    );
    await flushSidebar();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  // 【補足】Managed のセッション行はホストが createPortal で managedWorkspaces 内の要素へ差し込む。
  // 検索ダイアログ表示中にその（ポータル経由の）行をクリックしたら、行のクリック処理が実行され、
  // かつ検索ダイアログが閉じて検索文字列がリセットされることを確認する。
  // ref={setTarget} は、DOM 要素がマウントされたら state に保存する「コールバック ref」の書き方。
  it('closes session search when a Managed row arrives through a portal', async () => {
    const onSearchQueryChange = vi.fn();
    const selected: string[] = [];

    function PortalHost() {
      const [target, setTarget] = React.useState<HTMLElement | null>(null);
      return (
        <>
          <I18nProvider language="en">
            <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
              <WebShellSidebar
                archivedSessionsTarget={null}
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
                onError={() => {}}
                managedWorkspaces={<div ref={setTarget} />}
                onSearchQueryChange={onSearchQueryChange}
                sessionActions={{ inlineItems: ['delete'] }}
              />
            </McpAppGeneratedUiOwnerContext.Provider>
          </I18nProvider>
          {target
            ? createPortal(
                <div
                  data-managed-session-id="managed-1"
                  role="button"
                  tabIndex={0}
                  onClick={() => selected.push('managed-1')}
                >
                  Managed session
                </div>,
                target,
              )
            : null}
        </>
      );
    }

    act(() => root.render(<PortalHost />));
    await flushSidebar();
    act(() =>
      click(
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search sessions"]',
        )!,
      ),
    );
    await flushSidebar();
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search sessions"]',
    )!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Managed needle');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushSidebar();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('Managed needle');
    const row = document.querySelector('[data-managed-session-id="managed-1"]');
    expect(row).not.toBeNull();
    act(() => (row as HTMLElement).click());
    await flushSidebar();
    expect(selected).toEqual(['managed-1']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onSearchQueryChange).toHaveBeenLastCalledWith('');
  });

  // 【補足】検索ダイアログを開閉しても、Managed のナビゲーションはアンマウント→再マウントされず
  // （useEffect が 1 回しか走らない = mounts の長さが 1 のまま）、ダイアログ内とサイドバー内を移動するだけであること。
  // 再マウントされると Managed 側の状態（スクロール位置や読み込み済みデータ）が失われるため。
  it('keeps the Managed navigation mounted across search open and close', async () => {
    const mounts: number[] = [];

    function ManagedNavigation() {
      React.useEffect(() => {
        mounts.push(1);
      }, []);
      return <div data-managed-session-id="managed-1">Managed session</div>;
    }

    function PortalHost() {
      const [target, setTarget] = React.useState<HTMLElement | null>(null);
      return (
        <>
          <I18nProvider language="en">
            <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
              <WebShellSidebar
                archivedSessionsTarget={null}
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
                onError={() => {}}
                managedWorkspaces={<div ref={setTarget} />}
                sessionActions={{ inlineItems: ['delete'] }}
              />
            </McpAppGeneratedUiOwnerContext.Provider>
          </I18nProvider>
          {target ? createPortal(<ManagedNavigation />, target) : null}
        </>
      );
    }

    act(() => root.render(<PortalHost />));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      container.querySelector('[data-managed-session-id="managed-1"]'),
    ).not.toBeNull();

    const searchButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Search sessions"]',
      )!;
    act(() => click(searchButton()));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      document.querySelector(
        '[role="dialog"] [data-managed-session-id="managed-1"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      document
        .querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
    });
    await flushSidebar();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mounts).toHaveLength(1);
    expect(
      container.querySelector('[data-managed-session-id="managed-1"]'),
    ).not.toBeNull();

    act(() => click(searchButton()));
    await flushSidebar();
    expect(mounts).toHaveLength(1);
    expect(
      document.querySelector(
        '[role="dialog"] [data-managed-session-id="managed-1"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】#12619 の本題: 現在開いているセッションでもアイドルなら削除でき、確認ダイアログを経て
  // deleteSession が呼ばれること。onSessionsDeleted には「接続中だったセッション ID」も渡されること。
  it('deletes the current session from the sidebar row when it is idle', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
      makeSession('session-other', { displayName: 'Other session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    const onSessionsDeleted = vi.fn();

    renderSidebar({ onSessionsDeleted });
    await flushSidebar();

    const deleteButton = findSessionDeleteButton('Current session');
    expect(deleteButton.disabled).toBe(false);
    // No "current session cannot be deleted" tooltip anymore.
    // 「現在のセッションは削除できません」というツールチップはもう出ない。
    expect(deleteButton.title).toBe('Delete');

    act(() => click(deleteButton));
    await flushSidebar();

    const confirm = confirmDeleteButton();
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(active.deleteSession).toHaveBeenCalledWith('session-current');
    // The row is the attached one, so the sidebar reports the id it captured
    // at confirm time: the daemon's terminal `session_closed` frame clears the
    // attachment before the delete response resolves (#12619).
    // この行は接続中のセッションなので、サイドバーは確認時点で控えておいた ID を報告する。
    // デーモンが送る終端の `session_closed` フレームによって、削除 API の応答が返る前に接続状態
    // （connection.sessionId）がクリアされてしまうため（#12619）。
    expect(onSessionsDeleted).toHaveBeenCalledWith(['session-current'], {
      attachedSessionId: 'session-current',
    });
  });

  // 【補足】現在のセッションがプロンプト実行中なら削除ボタンは無効であること。
  it('disables delete for the current session while it is running', async () => {
    active.sessions = [
      makeSession('session-current', {
        displayName: 'Current session',
        hasActivePrompt: true,
      }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';

    renderSidebar();
    await flushSidebar();

    expect(findSessionDeleteButton('Current session').disabled).toBe(true);
  });

  // 【補足】現在でないセッションの削除は従来どおり動き、attachedSessionId は undefined で通知されること。
  it('still deletes a non-current session unchanged', async () => {
    active.sessions = [
      makeSession('session-current', { displayName: 'Current session' }),
      makeSession('session-other', { displayName: 'Other session' }),
    ];
    active.data = active.sessions;
    connection.sessionId = 'session-current';
    const onSessionsDeleted = vi.fn();

    renderSidebar({ onSessionsDeleted });
    await flushSidebar();

    const deleteButton = findSessionDeleteButton('Other session');
    expect(deleteButton.disabled).toBe(false);

    act(() => click(deleteButton));
    await flushSidebar();

    const confirm = confirmDeleteButton();
    expect(confirm).toBeDefined();
    await act(async () => {
      confirm!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(active.deleteSession).toHaveBeenCalledWith('session-other');
    expect(onSessionsDeleted).toHaveBeenCalledWith(['session-other'], {
      attachedSessionId: undefined,
    });
  });
});

// 【補足】MCP App の生成 UI（Generated UI）の後始末の検証。セッションを削除すると、そのセッションに
// 紐づく生成 UI の状態も破棄する必要がある。サイドバーは削除 API を呼ぶ「前」に
// owner.captureSessionDeletion(workspaceCwd) を呼んで後始末用コールバックを取得しておき、
// 削除が成功（removed）または既に存在しない（notFound）と判明したら、そのコールバックに ID を渡す。
describe('WebShellSidebar Generated UI deletion cleanup', () => {
  // 【補足】セカンダリワークスペースのセッション削除で:
  // 1. 確認ダイアログで確定するまでは capture を呼ばない
  // 2. capture はセッションの所属ワークスペース（/tmp/other）で呼ばれ、削除 API より先に呼ばれる
  //    （invocationCallOrder で呼び出し順を比較）
  // 3. 削除 API はセカンダリ側のクライアントで呼ばれ、プライマリの deleteSession は呼ばれない
  // 4. removed でも notFound でも後始末コールバックに ID が渡る
  // ことを、ワークスペース固定（locked）の有無 × 結果の 4 通りで確認する。
  it.each([
    { locked: false, outcome: 'removed' },
    { locked: false, outcome: 'notFound' },
    { locked: true, outcome: 'removed' },
    { locked: true, outcome: 'notFound' },
  ])(
    'cleans up a $outcome secondary session in its own workspace (locked: $locked)',
    async ({ locked, outcome }) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      deleteSessionsData.mockResolvedValue({
        removed: outcome === 'removed' ? ['same'] : [],
        notFound: outcome === 'notFound' ? ['same'] : [],
        errors: [],
      });
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const onSessionsDeleted = vi.fn();
      renderSidebar({ ...props, onSessionsDeleted });
      await expandSecondaryWorkspace();

      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      expect(capture).not.toHaveBeenCalled();
      act(() => click(confirmDeleteButton()!));
      await flushSidebar();

      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
        deleteSessionsData.mock.invocationCallOrder[0]!,
      );
      expect(deleteSessionsData).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(deleted).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(active.deleteSession).not.toHaveBeenCalled();
      expect(onSessionsDeleted).toHaveBeenCalledWith(['same'], {
        attachedSessionId: undefined,
      });
      if (!locked) {
        expect(container.textContent).toContain('Primary same ID');
      }
    },
  );

  // 【補足】削除 API の応答が遅れている間に生成 UI の所有者（generatedUiOwner）が別のものに入れ替わっても、
  // 完了時には「削除開始時に capture した」コールバックが使われ、新しい所有者には通知しないこと。
  // 未解決の Promise を返し、外に取り出した resolveDeletion で後から完了させて遅延を再現している。
  it.each([false, true])(
    'uses the captured owner when a delayed secondary delete finishes (locked: %s)',
    async (locked) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      const deleted = vi.fn();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const result = { removed: ['same'], notFound: [], errors: [] };
      let resolveDeletion!: (value: typeof result) => void;
      deleteSessionsData.mockReturnValue(
        new Promise<typeof result>((resolve) => {
          resolveDeletion = resolve;
        }),
      );
      renderSidebar(props);
      await expandSecondaryWorkspace();
      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      act(() => click(confirmDeleteButton()!));
      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(deleteSessionsData).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(deleted).not.toHaveBeenCalled();

      const nextDeleted = vi.fn();
      const nextCapture = vi.fn(() => nextDeleted);
      generatedUiOwner = {
        ...deletionOwner(nextCapture),
        scopeId: 'replacement-owner',
        workspaceCwd: '/replacement',
      };
      renderSidebar(props);
      await act(async () => resolveDeletion(result));
      await flushSidebar();

      expect(deleted).toHaveBeenCalledExactlyOnceWith(['same']);
      expect(nextCapture).not.toHaveBeenCalled();
      expect(nextDeleted).not.toHaveBeenCalled();
    },
  );

  // 【補足】削除に失敗した場合（結果の errors に入る / リクエスト自体が reject される）は、後始末コールバックに
  // 何も渡さず（セッションは残っているので生成 UI も残す）、onSessionsDeleted も呼ばず、
  // onError に「Failed to delete session」として通知すること。
  it.each([
    { locked: false, failure: 'item error' },
    { locked: false, failure: 'request rejection' },
    { locked: true, failure: 'item error' },
    { locked: true, failure: 'request rejection' },
  ])(
    'keeps retained secondary sessions after $failure (locked: $locked)',
    async ({ locked, failure }) => {
      const { deleteSessionsData, props } = secondaryDeletion(locked);
      if (failure === 'item error') {
        deleteSessionsData.mockResolvedValue({
          removed: [],
          notFound: [],
          errors: [{ sessionId: 'same', error: 'daemon denied delete' }],
        });
      } else {
        deleteSessionsData.mockRejectedValue(new Error('daemon denied delete'));
      }
      const deleted = vi.fn<(sessionIds: readonly string[]) => void>();
      const capture = vi.fn(() => deleted);
      generatedUiOwner = deletionOwner(capture);
      const onError = vi.fn();
      const onSessionsDeleted = vi.fn();
      renderSidebar({ ...props, onError, onSessionsDeleted });
      await expandSecondaryWorkspace();
      act(() => click(findSessionDeleteButton('Secondary same ID')));
      await flushSidebar();
      act(() => click(confirmDeleteButton()!));
      await flushSidebar();

      expect(capture).toHaveBeenCalledExactlyOnceWith('/tmp/other');
      expect(deleted.mock.calls.flatMap(([ids]) => ids)).toEqual([]);
      expect(active.deleteSession).not.toHaveBeenCalled();
      expect(onSessionsDeleted).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'daemon denied delete' }),
        'Failed to delete session',
      );
    },
  );
});
