// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
import { readWorkspaceOrder, writeWorkspaceOrder } from './workspaceOrder';
import { readWorkspaceFilter } from './SessionSortMenu';
import {
  hasWorkspaceExpansionPreference,
  readWorkspaceExpanded,
} from './workspaceExpansion';
import styles from './WebShellSidebar.module.css';

// 【補足】このファイルの役割: サイドバーのワークスペースセクション（作業ディレクトリごとのセッション一覧）の
// 「並び順」と「展開/折りたたみ状態」を検証するテスト。対象の主な機能:
//   - Display options のワークスペースフィルター（特定ワークスペース / No workspace / 全部）と Restore defaults
//   - 並び替え: メニューの Move up/down、ドラッグ＆ドロップ（ドラッグ中は一時的に全部折りたたみ、
//     終了/キャンセルで元に戻す）。保存先は localStorage（workspaceOrder.ts）、またはデーモンが
//     'workspace_order' 機能を広告していればサーバー（getWorkspaceOrder / setWorkspaceOrder）
//   - 展開状態の保存（workspaceExpansion.ts、キー `qwen.web-shell.sidebar.workspace-expanded:<id>`）と
//     「全部折りたたむ/全部展開」一括ボタン
//   - プライマリ（デーモン起動時のメインワークスペース）の交代・接続先ホストの切替・ワークスペースの追加削除が
//     起きても、古い設定や一括操作が別のワークスペースに誤って適用されないこと
//
// 【補足】vi.hoisted で接続・ワークスペース・セッション一覧のモック状態を自前定義する（共通ハーネスの
// createSidebarMocks は使わない）。vi.mock の巻き上げ後もファクトリから参照できる。
const { connection, workspace, workspaceActions, active } = vi.hoisted(() => {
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
          // The header actions poll git; answer as a non-git workspace.
          // 見出しの操作ボタンは git 情報をポーリングするので、git 管理外のワークスペースとして応答する。
          workspaceGit: vi
            .fn()
            .mockResolvedValue({ v: 2, workspaceCwd: '', branch: null }),
          listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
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
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    },
    active,
  };
});

// 【補足】デーモン接続系フックとセッションカタログ系フックを、上の固定オブジェクトを返すスタブに置き換える。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
  useConnection: () => connection,
  useActions: () => ({ renameSession: vi.fn() }),
  useWorkspace: () => workspace,
  useWorkspaceActions: () => workspaceActions,
  useSessions: () => active,
  useChannels: () => ({ data: undefined, catalog: [], channels: {} }),
}));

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

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

// 【補足】既定構成: 信頼済みワークスペース 3 つ（project がプライマリ）。'workspace_order' は含めないので、
// 並び順は既定では localStorage に保存される（サーバー保存のテストでは機能を追加する）。
const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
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
    {
      id: 'third',
      cwd: '/tmp/third',
      primary: false,
      trusted: true,
      removable: true,
    },
  ],
} satisfies NonNullable<typeof workspace.capabilities>;

let root: Root;
let container: HTMLDivElement;

function renderSidebar(): void {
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
          onLoadSession={() => {}}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】ワークスペース見出し行の一覧と、その表示順（名前要素の title 属性 = cwd）を DOM から取り出すヘルパー。
function workspaceRows(): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      '[class*="workspaceList"] [class*="headerRow"]',
    ),
  );
}

function workspaceOrderInDom(): string[] {
  return workspaceRows().map(
    (row) =>
      row.querySelector<HTMLElement>('[class*="name"][title]')?.title ?? '',
  );
}

// 【補足】jsdom は HTML5 ドラッグ＆ドロップ（DragEvent / DataTransfer）を実装していないので、
// 素の Event に dataTransfer と clientY（ポインターの縦位置）を後付けしてドラッグイベントを擬似的に発火する。
type DragTransfer = {
  effectAllowed: string;
  dropEffect?: string;
  setData: (format: string, data: string) => void;
};

function dispatchWorkspaceDrag(
  element: Element,
  name: string,
  transfer: DragTransfer,
  clientY = 0,
): void {
  const event = new Event(name, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: transfer },
    clientY: { value: clientY },
  });
  act(() => element.dispatchEvent(event));
}

// 【補足】以下はメニュー操作ヘルパー。指定 cwd の行の「Workspace actions」メニューを開く、
// メニュー項目を探して選ぶ、Display options → Workspace フィルターのサブメニュー（ArrowRight で開く）を操作する。
// Radix のメニューはポータルで document.body 直下に描画されるため document.body から探す。
async function openWorkspaceMenu(cwd: string): Promise<void> {
  const row = workspaceRows().find(
    (candidate) =>
      candidate.querySelector<HTMLElement>('[class*="name"]')?.title === cwd,
  );
  const button = row?.querySelector<HTMLButtonElement>(
    'button[aria-label="Workspace actions"]',
  );
  expect(button).toBeDefined();
  await act(async () => {
    clickSidebarElement(button!, true);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

function menuItemLabels(): string[] {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).map((item) => item.textContent?.trim() ?? '');
}

async function selectMenuItem(label: string): Promise<void> {
  const item = menuItem(label);
  expect(item).toBeDefined();
  await act(async () => {
    clickSidebarElement(item!, true);
    await Promise.resolve();
    await Promise.resolve();
  });
  await flushSidebar();
}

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

async function openWorkspaceFilter(): Promise<void> {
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
}

async function selectWorkspaceFilter(label: string): Promise<void> {
  await openWorkspaceFilter();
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

// 【補足】毎回 localStorage（並び順・展開状態の保存先）を消し、既定構成とサーバー順序 API のモックを初期化する。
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
  workspace.client.getWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
  workspace.client.setWorkspaceOrder
    .mockReset()
    .mockResolvedValue({ cwds: [] });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = '';
});

describe('WebShellSidebar workspace order', () => {
  // 【補足】フィルターで 1 つのワークスペースだけ / 「No workspace」（ワークスペースセクションなし）を選ぶと表示が
  // 絞られ、選択が保存される（'workspace:/tmp/second' / 'standalone'）。Restore defaults で全表示（'all'）に戻る。
  it('filters workspace sections and restores the default display options', async () => {
    renderSidebar();
    await flushSidebar();
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/project',
      '/tmp/second',
      '/tmp/third',
    ]);
    await selectWorkspaceFilter('second');
    expect(workspaceOrderInDom()).toEqual(['/tmp/second']);
    expect(readWorkspaceFilter(window.location.origin)).toBe(
      'workspace:/tmp/second',
    );
    await selectWorkspaceFilter('No workspace');
    expect(workspaceOrderInDom()).toEqual([]);
    expect(readWorkspaceFilter(window.location.origin)).toBe('standalone');
    await openDisplayMenu();
    await selectMenuItem('Restore defaults');
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/project',
      '/tmp/second',
      '/tmp/third',
    ]);
    expect(readWorkspaceFilter(window.location.origin)).toBe('all');
  });

  // 【補足】性能のテスト: 保存済みの展開状態は初回に読んだら state に保持し、無関係な再描画のたびに
  // localStorage.getItem を呼び直さないこと（vi.spyOn で Storage.prototype.getItem の呼び出しを監視）。
  // localStorage は同期 I/O なので、描画ごとに読むとサイドバーの描画が重くなる。
  it('does not reread saved expansion preferences on unrelated renders', async () => {
    const prefix = 'qwen.web-shell.sidebar.workspace-expanded:';
    for (const entry of capabilities.workspaces) {
      const id = entry.primary ? `primary:${entry.cwd}` : entry.id;
      localStorage.setItem(`${prefix}${id}`, 'false');
    }
    renderSidebar();
    await flushSidebar();
    expect(
      container.querySelector('button[aria-label="Expand all workspaces"]'),
    ).not.toBeNull();
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    renderSidebar();
    await flushSidebar();
    const reads = getItem.mock.calls.filter(([key]) => key.startsWith(prefix));
    getItem.mockRestore();
    expect(reads).toEqual([]);
  });

  // 【補足】サーバー保存（workspace_order）有効時、同じホストでプライマリが交代したら並び順をサーバーから
  // 読み直すこと（getWorkspaceOrder が 2 回）。読み直しだけで書き込み（setWorkspaceOrder）はしない。
  // mockResolvedValueOnce は「次の 1 回だけこの値を返す」設定。
  it('reloads the server order after a primary change at the same host', async () => {
    workspace.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_order'],
    };
    workspace.client.getWorkspaceOrder.mockResolvedValueOnce({
      cwds: ['/tmp/third', '/tmp/project', '/tmp/second'],
    });
    renderSidebar();
    await flushSidebar();
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/third',
      '/tmp/project',
      '/tmp/second',
    ]);
    workspace.client.getWorkspaceOrder.mockResolvedValueOnce({
      cwds: ['/tmp/second', '/tmp/third', '/tmp/project'],
    });
    workspace.capabilities = {
      ...workspace.capabilities,
      workspaces: capabilities.workspaces.map((entry) => ({
        ...entry,
        primary: entry.id === 'second',
      })),
    };
    renderSidebar();
    await flushSidebar();
    expect(workspace.client.getWorkspaceOrder).toHaveBeenCalledTimes(2);
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/second',
      '/tmp/third',
      '/tmp/project',
    ]);
    expect(workspace.client.setWorkspaceOrder).not.toHaveBeenCalled();
  });

  // 【補足】全部折りたたんだ後にプライマリとセカンダリの役割が入れ替わっても、各行は折りたたみのまま、
  // 一括ボタンは「Expand all」表示で、押すと全部展開されること（一括ボタンの表示と実状態がずれない）。
  it('keeps the bulk control in sync after primary and secondary roles change', async () => {
    workspace.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.slice(0, 2),
    };
    renderSidebar();
    await flushSidebar();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Collapse all workspaces"]',
        )!
        .click(),
    );
    await flushSidebar();
    workspace.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.slice(0, 2).map((entry) => ({
        ...entry,
        primary: entry.id === 'second',
      })),
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['false', 'false']);
    const expandAll = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand all workspaces"]',
    );
    expect(expandAll).not.toBeNull();
    act(() => expandAll!.click());
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['true', 'true']);
  });

  // 【補足】it.each は同じテストをパラメーター違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // ここでは「ドラッグ開始直後の一時折りたたみが既に始まっているか」の 2 通り。
  // ドラッグ中にドラッグ元のワークスペース（third）が削除され DOM から消えても、dragend で
  // 一時折りたたみ前の展開状態（project=展開, second=折りたたみ）に戻り、並び順も保存状態も壊れないこと。
  it.each([false, true])(
    'restores display when the drag source disappears (collapse started: %s)',
    async (collapseStarted) => {
      renderSidebar();
      await flushSidebar();
      act(() =>
        workspaceRows()[1]!
          .querySelector<HTMLButtonElement>('button[aria-expanded]')!
          .click(),
      );
      const source =
        workspaceRows()[2]!.querySelector<HTMLButtonElement>(
          '[draggable="true"]',
        )!;
      const event = new Event('dragstart', { bubbles: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData: vi.fn(), effectAllowed: '' },
      });
      act(() => source.dispatchEvent(event));
      if (collapseStarted) {
        await act(async () => {
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        });
        expect(
          workspaceRows()[0]!
            .querySelector('button[aria-expanded]')!
            .getAttribute('aria-expanded'),
        ).toBe('false');
      }
      workspace.capabilities = {
        ...capabilities,
        workspaces: capabilities.workspaces.filter(
          (entry) => entry.id !== 'third',
        ),
      };
      renderSidebar();
      await flushSidebar();
      expect(source.isConnected).toBe(false);
      act(() => source.dispatchEvent(new Event('dragend', { bubbles: true })));
      expect(
        workspaceRows().map((row) =>
          row
            .querySelector('button[aria-expanded]')!
            .getAttribute('aria-expanded'),
        ),
      ).toEqual(['true', 'false']);
      expect(readWorkspaceOrder(window.location.origin)).toEqual([]);
      expect(readWorkspaceExpanded('primary:/tmp/project')).toBe(true);
      expect(readWorkspaceExpanded('second')).toBe(false);
    },
  );

  // 【補足】ドラッグ中にワークスペースが 1 つ（ドラッグ元だけ）に減ったら並び替えの意味が無いので、
  // ドラッグ可能属性を外してドラッグを取り消し、dragend で展開状態を戻す。並び順は保存しない。
  it.each([false, true])(
    'cancels dragging when only the source remains (collapse started: %s)',
    async (collapseStarted) => {
      workspace.capabilities = {
        ...capabilities,
        workspaces: capabilities.workspaces.slice(0, 2),
      };
      renderSidebar();
      await flushSidebar();
      const source =
        workspaceRows()[0]!.querySelector<HTMLButtonElement>(
          '[draggable="true"]',
        )!;
      const event = new Event('dragstart', { bubbles: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData: vi.fn(), effectAllowed: '' },
      });
      act(() => source.dispatchEvent(event));
      if (collapseStarted) {
        await act(async () => {
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        });
        expect(source.getAttribute('aria-expanded')).toBe('false');
      }
      workspace.capabilities = {
        ...capabilities,
        workspaces: capabilities.workspaces.slice(0, 1),
      };
      renderSidebar();
      await flushSidebar();
      expect(source.isConnected).toBe(true);
      expect(source.hasAttribute('draggable')).toBe(false);
      act(() => source.dispatchEvent(new Event('dragend', { bubbles: true })));
      expect(source.getAttribute('aria-expanded')).toBe('true');
      expect(readWorkspaceOrder(window.location.origin)).toEqual([]);
    },
  );

  // 【補足】一括ボタンの挙動: 押すと全行を折りたたんで各行の状態を個別に保存し、ラベルは「Expand all」に変わる。
  // 1 行でも展開するとラベルは「Collapse all」に戻る（1 つでも開いていれば折りたたみ操作を提示）。
  // その後「折りたたむ→展開」と 2 回押すと全行展開され、個別の保存値も true になる。
  it('collapses and expands all workspace rows and persists individual choices', async () => {
    renderSidebar();
    await flushSidebar();
    const bulkButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label$="all workspaces"]',
      )!;
    const headers = () =>
      workspaceRows().map(
        (row) => row.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
      );
    act(() => bulkButton().click());
    expect(
      headers().map((button) => button.getAttribute('aria-expanded')),
    ).toEqual(['false', 'false', 'false']);
    expect(readWorkspaceExpanded('primary:/tmp/project')).toBe(false);
    expect(readWorkspaceExpanded('second')).toBe(false);
    expect(readWorkspaceExpanded('third')).toBe(false);
    expect(bulkButton().getAttribute('aria-label')).toBe(
      'Expand all workspaces',
    );
    act(() => headers()[1]!.click());
    expect(bulkButton().getAttribute('aria-label')).toBe(
      'Collapse all workspaces',
    );
    act(() => bulkButton().click());
    act(() => bulkButton().click());
    expect(
      headers().map((button) => button.getAttribute('aria-expanded')),
    ).toEqual(['true', 'true', 'true']);
    expect(readWorkspaceExpanded('second')).toBe(true);
  });

  // 【補足】ドラッグ＆ドロップの一連の流れ:
  //   1. second を折りたたんでおく（ユーザーの元の状態: 展開/折りたたみ/展開）
  //   2. third の dragstart → dataTransfer に独自 MIME 'application/x-qwen-workspace-cwd' で cwd を載せる
  //   3. 次のタイマー（setTimeout 0）で全行を一時的に折りたたむ（見出しだけにしてドロップしやすくする）。
  //      この一時状態は保存しない（third の保存値は true のまま）
  //   4. dragend（ドロップせず終了 = キャンセル）→ 元の展開状態に戻り、並び順は保存されない
  //   5. 再度ドラッグして project の上にドロップ → 並びが third, project, second になり保存され、展開状態も復元
  //   6. 直後に dragstart → dragend を即座に行う（折りたたみタイマー発火前）と、タイマーが後から折りたたまない
  it('temporarily collapses on drag, restores on cancellation and persists valid drops', async () => {
    renderSidebar();
    await flushSidebar();
    act(() =>
      workspaceRows()[1]!
        .querySelector<HTMLButtonElement>('button[aria-expanded]')!
        .click(),
    );
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const dispatchDrag = (element: Element, name: string, clientY = 0) =>
      dispatchWorkspaceDrag(element, name, transfer, clientY);
    const source =
      workspaceRows()[2]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(source, 'dragstart');
    expect(transfer.setData).toHaveBeenCalledWith(
      'application/x-qwen-workspace-cwd',
      '/tmp/third',
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['false', 'false', 'false']);
    expect(readWorkspaceExpanded('third')).toBe(true);
    dispatchDrag(source, 'dragend');
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['true', 'false', 'true']);
    expect(readWorkspaceOrder(window.location.origin)).toEqual([]);
    dispatchDrag(source, 'dragstart');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const target = container.querySelector(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    dispatchDrag(target, 'dragover');
    dispatchDrag(target, 'drop');
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/third',
      '/tmp/project',
      '/tmp/second',
    ]);
    expect(readWorkspaceOrder(window.location.origin)).toEqual([
      '/tmp/third',
      '/tmp/project',
      '/tmp/second',
    ]);
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['true', 'true', 'false']);
    const nextSource =
      workspaceRows()[0]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(nextSource, 'dragstart');
    dispatchDrag(nextSource, 'dragend');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(
      workspaceRows()[0]!
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
  });

  // 【補足】プライマリ（id 'primary'）を折りたたんだ後、プライマリが second に交代しても、
  // 「プライマリだから折りたたみ」という設定が新しいプライマリに引き継がれないこと（設定はワークスペース id に紐づく）。
  it('does not move a collapsed primary preference onto a different workspace', async () => {
    renderSidebar();
    await flushSidebar();
    act(() =>
      workspaceRows()[0]!
        .querySelector<HTMLButtonElement>('button[aria-expanded]')!
        .click(),
    );
    expect(readWorkspaceExpanded('primary')).toBe(false);
    workspace.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.slice(0, 2).map((entry) => ({
        ...entry,
        primary: entry.id === 'second',
      })),
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['false', 'true']);
    expect(readWorkspaceExpanded('second')).toBe(true);
  });

  // 【補足】ワークスペース一覧（workspaces）を広告しないデーモンでは、プライマリの id が分からないため
  // 暫定キー 'primary:<cwd>' で展開状態を保存する。接続先ホストが別のデーモンに切り替わったとき、
  // この暫定設定を新しいホストのプライマリ（other-primary）に引き継がないこと。
  it('does not carry a provisional preference across a host switch', async () => {
    connection.workspaceCwd = '/tmp/project-link';
    workspace.capabilities = {
      qwenCodeVersion: capabilities.qwenCodeVersion,
      features: capabilities.features,
    };
    renderSidebar();
    await flushSidebar();
    act(() =>
      workspaceRows()[0]!
        .querySelector<HTMLButtonElement>('button[aria-expanded]')!
        .click(),
    );
    expect(readWorkspaceExpanded('primary:/tmp/project-link')).toBe(false);
    workspace.baseUrl = 'http://other-host';
    workspace.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) => ({
        ...entry,
        id: `other-${entry.id}`,
        cwd: `/other${entry.cwd}`,
      })),
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['true', 'true', 'true']);
    expect(hasWorkspaceExpansionPreference('other-primary')).toBe(false);
  });

  // 【補足】一括折りたたみの直後にホストが切り替わっても、その一括要求を新しいホストのワークスペースに
  // 適用しない（全行展開のまま、other-* の保存値も作られない）。
  it('does not apply a bulk request to a newly focused host', async () => {
    renderSidebar();
    await flushSidebar();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Collapse all workspaces"]',
        )!
        .click(),
    );
    workspace.baseUrl = 'http://other-host';
    workspace.capabilities = {
      ...capabilities,
      workspaces: capabilities.workspaces.map((entry) => ({
        ...entry,
        id: `other-${entry.id}`,
        cwd: `/other${entry.cwd}`,
      })),
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows().map((row) =>
        row
          .querySelector('button[aria-expanded]')!
          .getAttribute('aria-expanded'),
      ),
    ).toEqual(['true', 'true', 'true']);
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.workspace-expanded:other-second',
      ),
    ).toBeNull();
  });

  // 【補足】以前に実行した一括折りたたみを、後から追加されたワークスペースに再適用しない
  // （新しい行は既定の展開状態で、保存値も作られない）。一括操作は「押した時点の行」だけが対象。
  it('does not replay an earlier bulk action on a newly added workspace', async () => {
    renderSidebar();
    await flushSidebar();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Collapse all workspaces"]',
        )!
        .click(),
    );
    await flushSidebar();
    workspace.capabilities = {
      ...capabilities,
      workspaces: [
        ...capabilities.workspaces,
        {
          id: 'new-workspace',
          cwd: '/tmp/new-workspace',
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows()[3]!
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.workspace-expanded:new-workspace',
      ),
    ).toBeNull();
  });

  // 【補足】キーボード/メニュー操作による並び替え: third のメニューで Move up → second と入れ替わり、保存される。
  it('moves a workspace up and persists the new order', async () => {
    renderSidebar();
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/project',
      '/tmp/second',
      '/tmp/third',
    ]);

    await openWorkspaceMenu('/tmp/third');
    await selectMenuItem('Move up');

    expect(workspaceOrderInDom()).toEqual([
      '/tmp/project',
      '/tmp/third',
      '/tmp/second',
    ]);
    expect(readWorkspaceOrder(window.location.origin)).toEqual([
      '/tmp/project',
      '/tmp/third',
      '/tmp/second',
    ]);
  });

  // 【補足】保存済み順序に third しか無い場合、third を先頭にし、保存に無いワークスペースは既定順で後ろに足す
  // （後から追加されたワークスペースが消えたり先頭に割り込んだりしない）。
  it('restores a stored order and appends unlisted workspaces last', async () => {
    writeWorkspaceOrder(window.location.origin, ['/tmp/third']);
    renderSidebar();

    expect(workspaceOrderInDom()).toEqual([
      '/tmp/third',
      '/tmp/project',
      '/tmp/second',
    ]);
  });

  // 【補足】先頭行には Move up を、末尾行には Move down を出さない（効果の無い操作を見せない）。
  it('offers only the moves that can change the order', async () => {
    renderSidebar();

    await openWorkspaceMenu('/tmp/project');
    expect(menuItemLabels()).toContain('Move down');
    expect(menuItemLabels()).not.toContain('Move up');

    await openWorkspaceMenu('/tmp/third');
    expect(menuItemLabels()).toContain('Move up');
    expect(menuItemLabels()).not.toContain('Move down');
  });

  // 【補足】ドロップ位置の判定: ターゲット行の高さ 20px に対しポインター y=18（中点 10 より下）なら
  // 「行の後ろ」に挿入する（ドロップ表示に workspaceDropAfter クラスが付く）。jsdom はレイアウト計算をしないので
  // getBoundingClientRect を差し替えて行の位置を与えている。
  it('drops after a row when the pointer is past its midpoint', async () => {
    renderSidebar();
    await flushSidebar();
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const dispatchDrag = (element: Element, name: string, clientY = 0) =>
      dispatchWorkspaceDrag(element, name, transfer, clientY);
    const source =
      workspaceRows()[2]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(source, 'dragstart');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const target = container.querySelector<HTMLElement>(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    target.getBoundingClientRect = () => ({
      top: 0,
      height: 20,
      bottom: 20,
      left: 0,
      right: 100,
      width: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    dispatchDrag(target, 'dragover', 18);
    expect(target.classList.contains(styles.workspaceDropAfter)).toBe(true);
    dispatchDrag(target, 'drop', 18);
    expect(workspaceOrderInDom()).toEqual([
      '/tmp/project',
      '/tmp/third',
      '/tmp/second',
    ]);
    expect(readWorkspaceOrder(window.location.origin)).toEqual([
      '/tmp/project',
      '/tmp/third',
      '/tmp/second',
    ]);
  });

  // 【補足】dragover で付いたドロップ位置表示（workspaceDropBefore）が、dragleave で外れること
  // （行から外れたのに挿入線が残らない）。
  it('clears the drop indicator when the pointer leaves the row', async () => {
    renderSidebar();
    await flushSidebar();
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const dispatchDrag = (element: Element, name: string, clientY = 0) =>
      dispatchWorkspaceDrag(element, name, transfer, clientY);
    const source =
      workspaceRows()[2]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(source, 'dragstart');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const target = container.querySelector<HTMLElement>(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    dispatchDrag(target, 'dragover');
    expect(target.classList.contains(styles.workspaceDropBefore)).toBe(true);
    dispatchDrag(target, 'dragleave');
    expect(target.classList.contains(styles.workspaceDropBefore)).toBe(false);
    dispatchDrag(source, 'dragend');
  });

  // 【補足】ドラッグ中の一時折りたたみで内容が縮みスクロール位置が変わっても（ここでは 0 にされる）、
  // dragend で元のスクロール位置（150）に戻すこと。戻さないとドラッグ前に見ていた場所を見失う。
  it('restores the sidebar scroll position after the drag collapse', async () => {
    renderSidebar();
    await flushSidebar();
    const body = container.querySelector<HTMLElement>(`.${styles.body}`)!;
    body.scrollTop = 150;
    const transfer = { effectAllowed: '', setData: vi.fn() };
    const dispatchDrag = (element: Element, name: string) =>
      dispatchWorkspaceDrag(element, name, transfer);
    const source =
      workspaceRows()[2]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(source, 'dragstart');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(
      workspaceRows()[0]!
        .querySelector('button[aria-expanded]')!
        .getAttribute('aria-expanded'),
    ).toBe('false');
    body.scrollTop = 0;
    dispatchDrag(source, 'dragend');
    expect(body.scrollTop).toBe(150);
  });

  // 【補足】デーモンが 'workspace_order' を広告していれば、ドロップ後の並び順を setWorkspaceOrder で
  // サーバーに保存し、localStorage には書かない（複数ブラウザ/端末で同じ順序を共有するため）。
  it('saves a drag reorder to the server when the capability is advertised', async () => {
    workspace.capabilities = {
      ...capabilities,
      features: [...capabilities.features, 'workspace_order'],
    };
    workspace.client.getWorkspaceOrder.mockResolvedValueOnce({ cwds: [] });
    renderSidebar();
    await flushSidebar();
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const dispatchDrag = (element: Element, name: string) =>
      dispatchWorkspaceDrag(element, name, transfer);
    const source =
      workspaceRows()[2]!.querySelector<HTMLButtonElement>(
        '[draggable="true"]',
      )!;
    dispatchDrag(source, 'dragstart');
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    const target = container.querySelector<HTMLElement>(
      '[data-sidebar-workspace="/tmp/project"]',
    )!;
    dispatchDrag(target, 'dragover');
    dispatchDrag(target, 'drop');
    await flushSidebar();
    expect(workspace.client.setWorkspaceOrder).toHaveBeenCalledWith([
      '/tmp/third',
      '/tmp/project',
      '/tmp/second',
    ]);
    expect(readWorkspaceOrder(window.location.origin)).toEqual([]);
  });

  // 【補足】暫定キー 'primary:/tmp/project-link'（ワークスペース一覧が未取得の間に使うキー）で保存した
  // 折りたたみ設定が、一覧取得後に正式な id 'primary' のキーへ移し替えられ（マイグレーション）、
  // 暫定キーは削除されること。移し替えないと、一覧取得の前後で折りたたみ状態が変わってしまう。
  it('migrates a provisional primary expansion preference onto the workspace id', async () => {
    localStorage.setItem(
      'qwen.web-shell.sidebar.workspace-expanded:primary:/tmp/project-link',
      'false',
    );
    connection.workspaceCwd = '/tmp/project-link';
    workspace.capabilities = {
      qwenCodeVersion: capabilities.qwenCodeVersion,
      features: capabilities.features,
    };
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows()[0]!
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    workspace.capabilities = capabilities;
    renderSidebar();
    await flushSidebar();
    expect(
      workspaceRows()[0]!
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(readWorkspaceExpanded('primary')).toBe(false);
    expect(hasWorkspaceExpansionPreference('primary:/tmp/project-link')).toBe(
      false,
    );
  });
});
