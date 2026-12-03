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
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { LONG_PRESS_DELAY_MS } from './use-long-press';
import { TOUCH_SIDEBAR_MEDIA_QUERY } from './use-touch-sidebar-actions';

// 【補足】このファイルの役割: スマートフォン/タブレットなどタッチ操作時のサイドバーのセッション行操作を検証するテスト。
// タッチ環境（CSS メディアクエリ '(pointer: coarse)' = 指など粗いポインター）では:
//   - 行内のアクションボタンを「More actions」1 つにまとめ、押すと画面下からのアクションシート
//     （SessionActionSheet.tsx、data-web-shell-session-action-sheet）を開く
//   - 行の長押し（LONG_PRESS_DELAY_MS = 450ms、use-long-press.ts）でもシートを開き、指を離したときの
//     後続 click は飲み込む（誤ってセッションを開いたりシート内ボタンを押したりしない）
//   - 名前変更はインライン編集ではなくダイアログ（SessionRenameDialog）、グループ選択はシート内で行う
// マウス環境ではデスクトップ用 UI（行内 Pin + ドロップダウン）が変わらないことも確認する。
// 判定ロジックは use-touch-sidebar-actions.ts、描画は WebShellSidebar.tsx。
//
// 【補足】colorOptions はグループの色候補、searchWorkspaceSessions は検索 API のモックを有効にするオプション。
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

// 【補足】デーモン接続・セッションカタログ系フックは共通ハーネスのモックに委譲する
// （mocks はアロー関数経由で遅延参照。vi.mock の巻き上げ対策）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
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
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

// 【補足】ライブ（音声通話などのリアルタイムセッション）の在席状態のモック。null なら通話なし。
// 'starting' は通話準備中で、シート内の状態表示の優先順位テストで使う。
let mockLivePresence: {
  state: 'starting' | 'connected' | 'idle';
  coordinator?: { sessionId?: string };
  callId?: string;
} | null = null;

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => mockLivePresence,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellPortalRootContext } = await import('../../portalRoot');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

// 【補足】シートに Pin / Group / Export / Archive / Rename などの全操作が出るよう、関連機能をすべて広告する。
const fullCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'session_organization',
    'session_export',
    'session_archive',
    'workspace_session_metadata',
  ],
};

let root: Root | undefined;
let container: HTMLDivElement;
let portalRoot: HTMLDivElement;
let originalMatchMedia: typeof window.matchMedia;
const updateSessionMetadataMock = vi.fn().mockResolvedValue({
  displayName: 'Renamed from dialog',
});

// 【補足】jsdom には window.matchMedia が無いので差し替える。TOUCH_SIDEBAR_MEDIA_QUERY に対してだけ
// matches を返し、タッチ環境かどうかをテストごとに切り替える。afterEach で元に戻す。
function setTouchMedia(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === TOUCH_SIDEBAR_MEDIA_QUERY ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

// 【補足】WebShellPortalRootContext でポータル先（portalRoot）を指定して描画する。アクションシートや
// ダイアログはこの portalRoot 内に描画されるので、検証は portalRoot.querySelector で行う。
function renderSidebar(
  props: Partial<React.ComponentProps<typeof WebShellSidebar>> = {},
): void {
  act(() => {
    root?.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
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
            onError={() => {}}
            {...props}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
}

// 【補足】jsdom の PointerEvent は不完全なので、MouseEvent を作って pointerType（'touch' / 'mouse'）・
// pointerId・isPrimary を後付けで定義し、タッチのポインターイベントを擬似的に作る。
function makePointerEvent(
  type: string,
  init: {
    pointerType?: string;
    pointerId?: number;
    isPrimary?: boolean;
    clientX?: number;
    clientY?: number;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 20,
    clientY: init.clientY ?? 20,
  });
  Object.defineProperty(event, 'pointerType', {
    value: init.pointerType ?? 'touch',
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

const sessionAlpha: DaemonSessionSummary = makeSession('alpha', {
  displayName: 'Alpha touch session',
  workspaceCwd: '/tmp/project',
  branch: { name: 'feat/mobile-sheet' },
  updatedAt: '2026-11-28T10:00:00Z',
});

// 【補足】既定状態: マウス環境、全機能対応、別セッションが表示中（other-current。alpha を開くと loadSession が
// 呼ばれるので「開かれていない」ことを検証できる）、セッションは alpha 1 件、グループ「Mobile」が 1 つ。
beforeEach(() => {
  mockLivePresence = null;
  window.localStorage.clear();
  originalMatchMedia = window.matchMedia;
  setTouchMedia(false);
  connection.capabilities = fullCapabilities;
  connection.sessionId = 'other-current';
  connection.workspaceCwd = '/tmp/project';
  workspace.capabilities = {
    ...fullCapabilities,
    workspaceCwd: '/tmp/project',
  };
  updateSessionMetadataMock.mockClear();
  workspace.client.workspaceByCwd.mockImplementation(() => ({
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    listSessionGroups: workspaceActions.listSessionGroups,
    updateSessionMetadata: updateSessionMetadataMock,
    updateSessionOrganization: workspaceActions.updateSessionOrganization,
    gitStatus: vi.fn().mockResolvedValue({ branch: 'main' }),
  }));
  active.sessions = [sessionAlpha];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = [];
  archived.sessions = [];
  archived.data = [];
  loadSession.mockClear();
  workspaceActions.updateSessionOrganization.mockClear();
  workspaceActions.updateSessionOrganization.mockResolvedValue(undefined);
  workspaceActions.listSessionGroups.mockResolvedValue({
    groups: [{ id: 'g-mobile', name: 'Mobile', color: 'blue' }],
    colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
  });
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container?.remove();
  portalRoot?.remove();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.useRealTimers();
});

describe('WebShellSidebar touch actions (P0 + P1)', () => {
  // 【補足】タッチ環境で行内ボタンが More actions 1 つだけになり、押してもセッションは切り替わらず、
  // シートに詳細（表示名・ワークスペースパス・ブランチ・セッション ID とコピー）と操作一覧が出ること。
  it('collapses row actions to a single More button in touch mode and opens the bottom Action Sheet with details', async () => {
    setTouchMedia(true);
    renderSidebar();
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    expect(row).toBeDefined();

    // Only a single More actions trigger is rendered on touch (no inline Pin).
    // タッチ時は More actions のトリガーだけを描画する（行内の Pin ボタンは出さない）。
    const actionButtons = row.querySelectorAll(
      '[class*="sessionActions"] button',
    );
    expect(actionButtons).toHaveLength(1);
    expect(actionButtons[0]!.getAttribute('aria-label')).toBe('More actions');

    // Tapping More actions opens the Action Sheet without switching sessions.
    // More actions をタップするとアクションシートが開き、セッションは切り替わらない。
    act(() => {
      click(actionButtons[0]!);
    });
    expect(loadSession).not.toHaveBeenCalled();

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    );
    expect(sheet).not.toBeNull();
    expect(sheet?.textContent).toContain('Alpha touch session');
    expect(sheet?.textContent).toContain('/tmp/project');
    expect(sheet?.textContent).toContain('feat/mobile-sheet');
    expect(sheet?.textContent).toContain('alpha');
    expect(
      sheet?.querySelector('[data-web-shell-session-id-copy]'),
    ).not.toBeNull();
    expect(sheet?.textContent).toContain('Pin');
    expect(sheet?.textContent).toContain('Rename');
    expect(sheet?.textContent).toContain('Group');
    expect(sheet?.textContent).toContain('Archive');
    expect(sheet?.textContent).toContain('Delete');
  });

  // 【補足】タッチ時の名前変更: ダブルクリックでのインライン編集は起動せず、シートの Rename から
  // ダイアログを開き、入力して submit すると updateSessionMetadata('alpha', {displayName}) が呼ばれる。
  // vi.useFakeTimers() で偽タイマーにし、シートを閉じてからダイアログを開く遅延処理を runAllTimers で即時実行する。
  it('routes touch rename through SessionRenameDialog and ignores double-click inline rename', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;

    // Double click does not enter inline rename on touch.
    // タッチ時はダブルクリックでインライン名前変更に入らない。
    act(() => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(row.querySelector('input')).toBeNull();

    const moreButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const renameButton = Array.from(sheet.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Rename',
    )!;
    act(() => {
      click(renameButton);
    });
    act(() => {
      vi.runAllTimers();
    });

    // SessionRenameDialog opens instead of inline editor.
    // インライン編集欄ではなく SessionRenameDialog が開く。
    const dialog = portalRoot.querySelector('[data-web-shell-dialog]');
    expect(dialog).not.toBeNull();
    const input = dialog!.querySelector('input') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('Alpha touch session');

    const form = dialog!.querySelector('form')!;
    // 【補足】React の制御コンポーネント（controlled input）は value を直接代入しても変更を検知しないため、
    // HTMLInputElement.prototype の本来の value セッターを呼んでから input イベントを発火させる定番の手法。
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'Renamed from dialog');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(updateSessionMetadataMock).toHaveBeenCalledWith('alpha', {
      displayName: 'Renamed from dialog',
    });
  });

  // 【補足】シートの Group からシート内のグループ選択画面へ遷移し、「Mobile」を選ぶと
  // updateSessionOrganization('alpha', { groupId: 'g-mobile', color: null }) で保存されること。
  // グループ一覧の非同期取得を待つため Promise.resolve() を 2 回 await している。
  it('navigates to the in-sheet group picker and assigns a group on touch', async () => {
    setTouchMedia(true);
    renderSidebar();
    await flushSidebar();

    const moreButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    const groupButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Group'),
    )!;
    await act(async () => {
      click(groupButton);
      await Promise.resolve();
      await Promise.resolve();
    });

    const mobileGroup = Array.from(
      sheet.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ).find((b) => b.textContent?.includes('Mobile'))!;
    expect(mobileGroup).toBeDefined();

    await act(async () => {
      click(mobileGroup);
      await Promise.resolve();
    });
    expect(workspaceActions.updateSessionOrganization).toHaveBeenCalledWith(
      'alpha',
      { groupId: 'g-mobile', color: null },
    );
  });

  // 【補足】長押しの流れ: pointerdown で行に data-pressing="true"（押下中の見た目）が付き、
  // LONG_PRESS_DELAY_MS 経過でシートが開いて data-pressing が外れる。指を離した後の click は飲み込まれ、
  // セッションが開かれない（loadSession が呼ばれない）こと。
  it('opens the Action Sheet on touch long-press without switching sessions', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const title = row.querySelector('[data-web-shell-session-title]')!;

    act(() => {
      title.dispatchEvent(makePointerEvent('pointerdown'));
    });
    expect(row.dataset.pressing).toBe('true');

    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(row.dataset.pressing).toBeUndefined();
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();

    // Releasing the finger fires a trailing click which must be swallowed.
    // 指を離すと後続の click が発火するが、これは飲み込まなければならない。
    act(() => {
      title.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(loadSession).not.toHaveBeenCalled();
  });

  // 【補足】モバイルのドロワー表示（mobileOpen=true）では、ワークスペース見出しの操作ボタンが
  // hover 前提で隠されず（visibility: hidden にしない）、「Workspace actions」メニュー 1 つに集約されること。
  // タッチ端末には hover が無いので、隠すと操作できなくなるため。
  it('keeps workspace header actions unhidden and converged to WorkspaceMenu on mobileOpen', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar({
      mobileOpen: true,
      onNewSession,
      workspaces: [
        {
          id: 'ws-primary',
          cwd: '/repo',
          primary: true,
          trusted: true,
          removable: false,
        },
        {
          id: 'ws-other',
          cwd: '/repo/other',
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    });
    await flushSidebar();

    const actionContainers = container.querySelectorAll<HTMLElement>(
      '[data-workspace-actions]',
    );
    expect(actionContainers.length).toBeGreaterThan(0);
    for (const box of actionContainers) {
      // No inline visibility: hidden lock on touch/mobile drawer.
      // タッチ/モバイルのドロワーでは、インラインの visibility: hidden で固定しない。
      expect(box.style.visibility).not.toBe('hidden');
      const buttons = box.querySelectorAll('button');
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.getAttribute('aria-label')).toBe('Workspace actions');
    }
  });

  // 【補足】デスクトップ（マウス環境・ドロワーでない）では従来どおり行内に Pin と More actions の 2 ボタン。
  // タッチ対応の変更がデスクトップ UI を壊していないことの回帰テスト。
  it('keeps desktop inline Pin + DropdownMenu unchanged when not touch and not mobileOpen', async () => {
    setTouchMedia(false);
    renderSidebar({
      mobileOpen: false,
      sessionActions: { inlineItems: ['pin'] },
    });
    await flushSidebar();

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const actionButtons = row.querySelectorAll(
      '[class*="sessionActions"] button',
    );
    expect(actionButtons).toHaveLength(2);
    expect(actionButtons[0]!.getAttribute('aria-label')).toBe('Pin');
    expect(actionButtons[1]!.getAttribute('aria-label')).toBe('More actions');
  });

  // 【補足】iPad + トラックパッドのようなハイブリッド環境: メディアクエリ上は fine pointer（マウス扱い）で
  // デスクトップ UI が出るが、実際の操作が指（pointerType='touch'）なら、More のタップでドロップダウンではなく
  // シートを開き（二重に開かない）、行の長押しでもシートを開くこと。判定をメディアクエリだけでなく
  // 個々のイベントの pointerType でも行う設計の確認。
  it('supports touch long-press and finger taps on More in fine-pointer hybrid iPad layouts without opening a duplicate dropdown', async () => {
    vi.useFakeTimers();
    setTouchMedia(false);
    renderSidebar({
      mobileOpen: false,
      sessionActions: { inlineItems: ['pin'] },
    });
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const moreButton = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;

    // Finger tap on the desktop More trigger opens Action Sheet, not DropdownMenu.
    // デスクトップ用 More トリガーを指でタップすると、ドロップダウンではなくアクションシートが開く。
    act(() => {
      moreButton.dispatchEvent(
        makePointerEvent('pointerdown', { pointerType: 'touch' }),
      );
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-slot="dropdown-menu-content"]'),
    ).toBeNull();

    // Dismiss sheet, then verify finger long-press on the row also opens it.
    // シートを閉じてから、行を指で長押ししてもシートが開くことを確認する。
    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    act(() => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).toBeNull();

    const title = row.querySelector('[data-web-shell-session-title]')!;
    act(() => {
      title.dispatchEvent(
        makePointerEvent('pointerdown', { pointerType: 'touch' }),
      );
      vi.advanceTimersByTime(500);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-action-sheet]'),
    ).not.toBeNull();
    expect(loadSession).not.toHaveBeenCalled();
  });

  // 【補足】シート内の状態表示の優先順位: ツール実行の承認待ち（isWaitingForPermission）と
  // 音声チャット準備中（ライブの starting）が同時なら、ユーザーの操作が必要な「Needs approval」を優先表示する。
  it('keeps Needs approval ahead of the live starting cue in Action Sheet details', async () => {
    setTouchMedia(true);
    mockLivePresence = {
      state: 'starting',
      coordinator: { sessionId: 'alpha' },
    };
    active.sessions = [
      makeSession('alpha', {
        displayName: 'Approval pending voice session',
        workspaceCwd: '/tmp/project',
        isWaitingForPermission: true,
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const moreButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet.textContent).toContain('Needs approval');
    expect(sheet.textContent).not.toContain('Preparing voice chat');
  });

  // 【補足】ワークスペースに属さないスタンドアロンセッション（standalone_sessions_v1）のシートでは、
  // ワークスペース欄に翻訳済みの「No workspace」を出し、生の i18n キーや内部用の保存パス
  // （/private/standalone/...）を見せないこと。一覧は非同期取得なので vi.waitFor で行の出現を待つ。
  it('uses the translated No workspace label (never raw i18n key) for standalone sessions in Action Sheet', async () => {
    setTouchMedia(true);
    const standaloneCap = {
      ...fullCapabilities,
      features: [...fullCapabilities.features, 'standalone_sessions_v1'],
      workspaceCwd: '/tmp/project',
    };
    connection.capabilities = standaloneCap;
    workspace.capabilities = standaloneCap;
    (
      workspace.client as unknown as {
        listStandaloneSessionsPage?: ReturnType<typeof vi.fn>;
      }
    ).listStandaloneSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'standalone-1',
          displayName: 'Quick no-workspace note',
          workspaceCwd: '/private/standalone/standalone-1',
          updatedAt: '2026-11-28T10:00:00Z',
          context: { kind: 'standalone' },
        },
      ],
    });
    renderSidebar({
      onLoadStandaloneSession: vi.fn(),
      onStandaloneNotice: vi.fn(),
    });

    let standaloneRow: HTMLElement | undefined;
    await vi.waitFor(() => {
      standaloneRow = Array.from(
        container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
      ).find((el) => el.textContent?.includes('Quick no-workspace note'));
      expect(standaloneRow).toBeDefined();
    });
    const moreButton = standaloneRow!.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreButton);
    });

    const sheet = portalRoot.querySelector(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet.textContent).toContain('No workspace');
    expect(sheet.textContent).not.toContain('sidebar.standaloneWorkspaceLabel');
    expect(sheet.textContent).not.toContain('/private/standalone/standalone-1');
  });

  // 【補足】長押しで開いた直後のシートは指の真下に来ることがある。指を離した時の click が
  // シート内の Pin ボタンに当たっても実行されない（updateSessionOrganization が呼ばれない）こと、
  // Escape で閉じるとフォーカスが document.body ではなく行の More ボタンに戻ること（キーボード/支援技術向け）。
  it('swallows the long-press release click on a portaled sheet button and restores focus on Escape', async () => {
    vi.useFakeTimers();
    setTouchMedia(true);
    renderSidebar();
    await act(async () => {
      await Promise.resolve();
    });

    const row = Array.from(
      container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
    ).find((el) => el.textContent?.includes('Alpha touch session'))!;
    const title = row.querySelector('[data-web-shell-session-title]')!;
    const moreBtn = row.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;

    act(() => {
      title.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 11 }));
      vi.advanceTimersByTime(500);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();

    // Release click hit-tested against Pin inside the freshly mounted sheet
    // must be swallowed rather than running Pin immediately.
    // 指を離した時の click が、マウントされたばかりのシート内の Pin に当たった場合でも、
    // すぐに Pin を実行せず飲み込まなければならない。
    const pinButton = Array.from(sheet.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Pin'),
    )!;
    act(() => {
      window.dispatchEvent(makePointerEvent('pointerup', { pointerId: 11 }));
      pinButton.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(workspaceActions.updateSessionOrganization).not.toHaveBeenCalled();

    // Dismissing the long-press sheet via Escape restores focus to the row's
    // More trigger rather than dropping focus to document.body.
    // 長押しで開いたシートを Escape で閉じると、フォーカスは document.body に落ちず、
    // その行の More トリガーに戻る。
    act(() => {
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    act(() => {
      vi.runAllTimers();
    });
    expect(document.activeElement).toBe(moreBtn);
  });

  // 【補足】サイドバー幅が 280px 以下（containerWidth=260）だと aside に data-narrow が付き、
  // タッチ時の行内ボタン領域幅を表す CSS 変数 --session-actions-width が 26px（More ボタン 1 つ分）になる。
  // CSS 側の狭幅レイアウトと JS 側の幅計算がずれて文字が重ならないための確認。
  it('aligns --session-actions-width with containerWidth <= 280px data-narrow', async () => {
    setTouchMedia(true);
    renderSidebar({ containerWidth: 260 });
    await flushSidebar();

    const aside = container.querySelector('aside')!;
    expect(aside.hasAttribute('data-narrow')).toBe(true);
    const metaSlot = container.querySelector<HTMLElement>(
      '[class*="sessionMetaSlot"]',
    )!;
    expect(metaSlot.style.getPropertyValue('--session-actions-width')).toBe(
      '26px',
    );
  });

  // 【補足】オープンな PR が紐づくセッションでは、タッチのシートにも /autofix-pr（PR の CI 失敗やレビュー指摘を
  // エージェントに自動修正させる機能）の操作が出て、押すと新しいセッションでその PR URL を含むプロンプトが
  // 開始される（startInNewSession）。AutofixPrContext をテスト用の値で差し込み、デスクトップ版と同等の
  // 機能がタッチでも使えることを確認する。
  it('surfaces and triggers /autofix-pr actions inside the touch Action Sheet for open PR rows', async () => {
    setTouchMedia(true);
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([['', { available: true, watches: [] }]]);
    const autofixCtx = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('alpha', {
        displayName: 'Open PR touch session',
        workspaceCwd: '/tmp/project',
        prs: [
          {
            number: 9501,
            url: 'https://github.com/o/r/pull/9501',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;

    act(() => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <AutofixPrContext.Provider value={autofixCtx}>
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
                onError={() => {}}
              />
            </AutofixPrContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    await flushSidebar();

    const moreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    )!;
    act(() => {
      click(moreBtn);
    });

    const sheet = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-session-action-sheet]',
    )!;
    expect(sheet).not.toBeNull();
    // Both the embedded details PR row compact button and the sheet action item
    // are wired for touch parity with desktop.
    // シートに埋め込まれた詳細欄の PR 行のコンパクトボタンと、シートの操作項目の両方が配線されており、
    // タッチでもデスクトップと同等に使える。
    expect(
      sheet.querySelector('[data-testid="autofix-pr-action"]'),
    ).not.toBeNull();
    const autofixAction = Array.from(sheet.querySelectorAll('button')).find(
      (b) =>
        b.textContent?.includes('#9501') && b.textContent?.includes('Autofix'),
    );
    expect(autofixAction).toBeDefined();
    act(() => {
      click(autofixAction!);
    });
    expect(startInNewSession).toHaveBeenCalledTimes(1);
    expect(startInNewSession.mock.calls[0]?.[0]?.prompt).toContain(
      'https://github.com/o/r/pull/9501',
    );
  });
});
