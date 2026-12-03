// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
  DaemonSessionSearchResult,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WorkspaceSessionStats } from './workspaceOverviewModel';
import type { SessionTreeRenderOptions } from './sessionTree';

// 【補足】このファイルの役割: WorkspaceSection.tsx（サイドバーでワークスペース 1 つ分を表示するセクション。
// 見出し行・展開/折りたたみ・セッション一覧・git ブランチ表示・詳細ホバーカード・グループ分けなどを担う）の
// 大規模な単体テスト。デーモン（daemon、ローカルで動くバックエンド）の API クライアント DaemonClient を
// モックに差し替え、セッション一覧の取得・未信頼ワークスペースの読み取り専用表示・git 状態の取得タイミング・
// 概要（overview）取得の条件などを検証する。呼び出し元は WebShellSidebar.tsx（複数ワークスペースを並べる）。
//
// 【補足】vi.hoisted() は、中の処理を vi.mock() と同様にファイル先頭へ巻き上げて実行する。
// 下の vi.mock() のファクトリ関数から参照するモック関数（workspaceGit など）は、
// import より先に作られている必要があるためここで用意する（CLI テストの慣習にも合わせている）。
const {
  workspaceGit,
  workspaceGitBranches,
  workspaceGitCheckout,
  pickerWorkspaceClient,
} = vi.hoisted(() => {
  const workspaceGit = vi.fn();
  const workspaceGitBranches = vi.fn();
  const workspaceGitCheckout = vi.fn();
  // A stable client so the popover's memoized workspace handle (and thus its
  // fetch effect) stays referentially stable across renders.
  //
  // 日本語
  // 安定した（毎回同じ）クライアントを使い、ポップオーバー側でメモ化されたワークスペースハンドル
  // （ひいてはそのデータ取得用 effect）が再描画をまたいでも参照的に同一であり続けるようにする。
  // 【補足】参照が変わると React の useEffect が依存配列の変化とみなして再実行し、余計な取得が走ってしまう。
  const pickerWorkspaceClient = {
    workspaceByCwd: () => ({
      workspaceGit,
      workspaceGitBranches,
      workspaceGitCheckout,
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    }),
  };
  return {
    workspaceGit,
    workspaceGitBranches,
    workspaceGitCheckout,
    pickerWorkspaceClient,
  };
});

// Mock useWorkspace so BranchPickerPopover can render without a real provider.
// （実際のプロバイダーなしで BranchPickerPopover を描画できるよう、useWorkspace をモックする。）
// 【補足】importOriginal で本物のモジュールを読み込み、useWorkspace だけを差し替えて他はそのまま使う（部分モック）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      client: pickerWorkspaceClient,
      capabilities: { features: [] },
    }),
  };
});

import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';

// A stable client whose `workspaceByCwd` always returns the same `workspaceGit`
// mock, so call assertions accumulate regardless of how often the component
// re-resolves the workspace handle.
//
// 日本語
// workspaceByCwd が常に同じ workspaceGit モックを返す安定したクライアント。コンポーネントが
// ワークスペースハンドルを何度解決し直しても、呼び出しの検証回数が（同じモックに）累積していくようにする。
// 【補足】`as unknown as DaemonClient` は、必要なメソッドだけを持つオブジェクトを DaemonClient 型として扱わせる二段階の型アサーション。
function makeClient(): DaemonClient {
  return {
    workspaceByCwd: vi.fn(() => ({
      workspaceGit,
      workspaceGitBranches,
      workspaceGitCheckout,
      workspaceGitCreateBranch: vi.fn().mockResolvedValue(undefined),
      workspaceGitPush: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      workspaceGitPull: vi
        .fn()
        .mockResolvedValue({ success: true, output: '' }),
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    })),
  } as unknown as DaemonClient;
}

// 【補足】テスト対象やその依存は、上の vi.mock() を設定した後に動的 import（トップレベル await）で読み込む。
// こうすることで、モック済みの daemon-react-sdk を使った状態でコンポーネントが評価される。
const { I18nProvider } = await import('../../i18n');
const { SidebarHoverSuppressionContext } = await import(
  './sidebar-hover-suppression'
);
const { WorkspaceSection } = await import('./WorkspaceSection');
const { readWorkspaceExpanded, writeWorkspaceExpanded } = await import(
  './workspaceExpansion'
);

// 【補足】act() 環境フラグと、jsdom に無いポインター関連 API のダミー実装（Radix UI がこれらを呼ぶため）。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}
if (!Element.prototype.setPointerCapture) {
  Element.prototype.setPointerCapture = () => {};
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {};
}

// 【補足】信頼済みのプライマリワークスペース（削除不可）と、未信頼のワークスペース（削除可）のテスト用データ。
// 未信頼ワークスペースは安全のためセッションが読み取り専用で表示される。
const trustedWorkspace: DaemonWorkspaceCapability = {
  id: 'primary',
  cwd: '/tmp/project',
  primary: true,
  trusted: true,
  removable: false,
};

const untrustedWorkspace: DaemonWorkspaceCapability = {
  id: 'danger',
  cwd: '/tmp/danger',
  primary: false,
  trusted: false,
  removable: true,
};

let root: Root;
let container: HTMLDivElement;

// 【補足】WorkspaceSection を描画するヘルパー。overrides で必要な props だけを上書きでき、残りは既定値になる。
// 第 2 引数 hoverSuppressed は、メニュー表示中などにホバーカードを抑止するコンテキストの値。
// `Partial<{...}>` は全プロパティを省略可能にする型、`??` は左辺が null/undefined のときだけ右辺を使う演算子。
function renderSection(
  overrides: Partial<{
    workspace: DaemonWorkspaceCapability;
    client: DaemonClient;
    reloadToken: number;
    expanded: boolean;
    temporarilyCollapsed: boolean;
    expansionRequest: { scope: string; expanded: boolean };
    sourceType: string;
    channelGroupingEnabled: boolean;
    organizationEnabled: boolean;
    sessionCatalogRequestsEnabled: boolean;
    sessionGroupCatalog: DaemonSessionGroupCatalog;
    sessionLiveStateEnabled: boolean;
    overviewEnabled: boolean;
    overviewMenuOpen: boolean;
    renderHeader: (expanded: boolean) => ReactNode;
    headerActions: (
      visible: boolean,
      context: { overview: unknown; gitBranch: string | null | undefined },
    ) => ReactNode;
    sessionStats: WorkspaceSessionStats | null;
    renderSessions: boolean;
    excludePinned: boolean;
    limitSessions: boolean;
    editingSessionId: string;
    searchQuery: string;
    gitBranchWanted: boolean;
    untitledSessionLabel: string;
    renderSession: (
      session: DaemonSessionSummary,
      options?: {
        searchSnippet?: string | undefined;
        tree?: SessionTreeRenderOptions;
      },
    ) => ReactNode;
    onOpenPathLocally: (cwd: string) => Promise<void>;
    onOpenTerminalLocally: (cwd: string) => Promise<void>;
    onOpenGitDiff: (workspaceCwd: string) => void;
    onOpenCommit: (workspaceCwd: string) => void;
  }> = {},
  hoverSuppressed = false,
): void {
  act(() => {
    root.render(
      <SidebarHoverSuppressionContext.Provider value={hoverSuppressed}>
        <I18nProvider language="en">
          <WorkspaceSection
            workspace={overrides.workspace ?? trustedWorkspace}
            client={overrides.client ?? makeClient()}
            reloadToken={overrides.reloadToken ?? 0}
            expanded={overrides.expanded}
            temporarilyCollapsed={overrides.temporarilyCollapsed}
            expansionRequest={overrides.expansionRequest}
            untrustedLabel="Untrusted"
            readOnlyLabel="Read-only"
            trustToOpenLabel="Trust to open"
            noSessionsLabel="No sessions"
            loadErrorLabel="Load failed"
            untitledSessionLabel={overrides.untitledSessionLabel}
            organizationEnabled={overrides.organizationEnabled ?? false}
            sessionCatalogRequestsEnabled={
              overrides.sessionCatalogRequestsEnabled
            }
            sessionGroupCatalog={overrides.sessionGroupCatalog}
            sessionLiveStateEnabled={overrides.sessionLiveStateEnabled}
            excludePinned={overrides.excludePinned}
            limitSessions={overrides.limitSessions}
            editingSessionId={overrides.editingSessionId}
            searchQuery={overrides.searchQuery}
            sourceType={overrides.sourceType}
            channelGroupingEnabled={overrides.channelGroupingEnabled}
            ungroupedLabel="Ungrouped"
            renderSession={
              overrides.renderSession ??
              ((session: DaemonSessionSummary): ReactNode => (
                <div key={session.sessionId}>{session.displayName}</div>
              ))
            }
            overviewEnabled={overrides.overviewEnabled}
            overviewMenuOpen={overrides.overviewMenuOpen}
            renderHeader={overrides.renderHeader}
            headerActions={overrides.headerActions}
            sessionStats={overrides.sessionStats}
            renderSessions={overrides.renderSessions}
            gitBranchWanted={overrides.gitBranchWanted}
            onOpenPathLocally={overrides.onOpenPathLocally}
            onOpenTerminalLocally={overrides.onOpenTerminalLocally}
            onOpenGitDiff={overrides.onOpenGitDiff}
            onOpenCommit={overrides.onOpenCommit}
          />
        </I18nProvider>
      </SidebarHoverSuppressionContext.Provider>,
    );
  });
}

// 【補足】ワークスペースの MCP 情報取得（workspaceMcp）の呼び出しを観測できるクライアントを作る。
// 概要（overview）の取得が「必要なときだけ」行われるかを検証するテストで使う。
/** A client whose facet calls are observable, for the overview gating tests. */
function makeOverviewClient(
  sessions: DaemonSessionSummary[] = [],
): DaemonClient & { workspaceMcp: ReturnType<typeof vi.fn> } {
  const workspaceMcp = vi.fn().mockResolvedValue({
    v: 1,
    workspaceCwd: '/tmp/project',
    initialized: true,
    discoveryState: 'completed',
    servers: [],
  });
  const client = {
    workspaceMcp,
    workspaceByCwd: vi.fn(() => ({
      workspaceGit,
      workspaceMcp,
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
      listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
    })),
  };
  return client as unknown as DaemonClient & {
    workspaceMcp: ReturnType<typeof vi.fn>;
  };
}

// 【補足】setTimeout(0) を 1 回待って、モックの Promise 解決とそれに続く state 更新・再描画を反映させるヘルパー。
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】見出し行の git ブランチ表示（チップ）を取り出すヘルパー。
function gitChip(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-web-shell-git-branch]');
}

/** Open the workspace hover popover (300 ms delay) and return its dialog. */
// 【補足】偽タイマーで 300ms 進めてホバーカードを開く。keepFakeTimers が false なら開いた後に実タイマーへ戻す。
async function openDetailsDialog(keepFakeTimers = false): Promise<HTMLElement> {
  vi.useFakeTimers();
  const headerRow = container.querySelector<HTMLElement>(
    '[class*="headerRow"]',
  );
  await act(async () => {
    headerRow?.dispatchEvent(new Event('pointerover', { bubbles: true }));
    vi.advanceTimersByTime(300);
    await Promise.resolve();
  });
  if (!keepFakeTimers) vi.useRealTimers();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  return dialog!;
}

// 【補足】ホバーカード内のセッション数の行と、その中の種類別（実行中・要対応・合計）の件数を取り出すヘルパー。
function sessionCounts(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[data-web-shell-workspace-sessions]',
  );
}

function sessionCount(kind: 'Running' | 'Attention' | 'Total'): string | null {
  return (
    sessionCounts()?.querySelector<HTMLElement>(`[class*="Count${kind}"]`)
      ?.textContent ?? null
  );
}

// 【補足】各テスト前に localStorage と描画先を初期化し、git 関連のモックをリセットして既定の応答（ブランチ一覧は main のみ）を設定する。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  workspaceGit.mockReset();
  workspaceGitBranches.mockReset();
  workspaceGitBranches.mockResolvedValue({
    v: 1,
    workspaceCwd: '/tmp/project',
    available: true,
    local: [],
    remote: [],
    tags: [],
    recent: [],
    head: 'main',
    detached: false,
  });
  workspaceGitCheckout.mockReset();
  workspaceGitCheckout.mockResolvedValue(undefined);
});

// 【補足】各テスト後にアンマウントし、偽タイマーと vi.spyOn 等のモックを元に戻す。
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】見出しのラベルや、セッション行の表示・ホバー詳細、展開状態の保存などの基本表示を検証する。
describe('WorkspaceSection label', () => {
  // 【補足】ワークスペースに表示名があれば、cwd のフォルダー名（basename）より優先して表示することを確認する。
  it('prefers the workspace display name over the cwd basename', () => {
    renderSection({
      workspace: {
        ...trustedWorkspace,
        displayName: 'Payments API',
      },
    });

    expect(container.textContent).toContain('Payments API');
    expect(container.textContent).not.toContain('project');
  });

  // 【補足】表示名が空のセッションは、ID ではなく「Untitled session」のラベルで表示することを確認する。
  // 未信頼ワークスペースなので行は読み取り専用（role="note"）として描画される。
  it('labels a nameless session instead of showing its id', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440000',
          displayName: '',
          createdAt: '2026-01-01T00:00:00.000Z',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
      untitledSessionLabel: 'Untitled session',
    });
    await flush();

    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    expect(row.textContent).toBe('Untitled session');
    expect(row.textContent).not.toContain('550e8400');
    // The visible text drops the id; the accessible name keeps it so two
    // untitled read-only rows are not announced identically.
    //
    // 日本語
    // 表示テキストからは ID を外すが、アクセシブル名には残す。こうすることで、
    // 無題の読み取り専用行が 2 つあっても、スクリーンリーダーで同じ読み上げにならない。
    expect(row.getAttribute('aria-label')).toContain('550e8400');
  });

  // 【補足】読み取り専用行は title 属性（ブラウザ標準のツールチップ）を使わず、ホバーで詳細カードを出すことを確認する。
  // tabIndex が -1 なので Tab キーのフォーカス順には入らない（操作できない行のため）。
  it('shows read-only session details from row hover', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          displayName: 'A very long session name',
          createdAt: '2026-01-01T00:00:00.000Z',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(
      container.querySelector('[title="A very long session name"]'),
    ).toBeNull();
    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    expect(row.tabIndex).toBe(-1);
    vi.useFakeTimers();
    act(() => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    const tooltip = document.querySelector('[role="dialog"]');
    expect(tooltip?.textContent).toContain('A very long session name');
    expect(tooltip?.textContent).toContain('danger');
    expect(tooltip?.querySelector('[title="/tmp/danger"]')).not.toBeNull();
    vi.useRealTimers();
  });

  // 【補足】未信頼ワークスペースの行の詳細カードには readOnly が渡され、Autofix PR（PR の自動修正を開始する）ボタンが
  // 決して表示されないことを確認する。未信頼のコードに対してエージェントを自動実行させないための安全策。
  // AutofixPrContext は「どこでも開始可能」な寛容な設定（permissiveCtx）にして、readOnly だけが効いていることを示す。
  it('passes readOnly to untrusted row hover details so autofix PR buttons never appear', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-untrusted-pr',
          displayName: 'Untrusted PR session',
          workspaceCwd: '/tmp/danger',
          createdAt: '2026-01-01T00:00:00.000Z',
          prs: [
            {
              number: 77,
              url: 'https://github.com/o/r/pull/77',
              state: 'open',
            },
          ],
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const permissiveCtx: AutofixPrContextValue = {
      watchIndex: new Map(),
      lists: new Map([['', { available: true, watches: [] }]]),
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={permissiveCtx}>
            <WorkspaceSection
              workspace={untrustedWorkspace}
              client={client}
              expanded
              onToggle={() => {}}
              onNewSession={() => {}}
              onSelectSession={() => {}}
              activeSessionId={undefined}
              renderSessionRow={() => null}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    const row = container.querySelector<HTMLElement>('[role="note"]');
    if (!row) throw new Error('read-only row was not rendered');
    vi.useFakeTimers();
    act(() => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    const tooltip = document.querySelector('[role="dialog"]');
    expect(tooltip?.textContent).toContain('Pull Request #77');
    expect(
      tooltip?.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
    // Positive control: the exact same permissiveCtx renders Autofix when readOnly is absent.
    // （陽性対照: まったく同じ permissiveCtx でも、readOnly が無ければ Autofix ボタンが描画される。）
    // 【補足】陽性対照があることで、「そもそもボタンを出す条件を満たしていなかっただけ」という誤検知を排除できる。
    const { SessionDetailsTooltip } = await import('./SessionDetailsTooltip');
    act(() => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={permissiveCtx}>
            <SessionDetailsTooltip
              session={{
                sessionId: 'session-trusted-pr',
                workspaceCwd: '/tmp/danger',
                clientCount: 1,
                prs: [
                  {
                    number: 77,
                    url: 'https://github.com/o/r/pull/77',
                    state: 'open',
                  },
                ],
              }}
              label="Trusted PR session"
              time=""
              completedUnread={false}
            >
              <button type="button">Trusted PR session</button>
            </SessionDetailsTooltip>
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    const trustedTrigger = container.querySelector<HTMLElement>('button')!;
    act(() => {
      trustedTrigger.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(
      document.querySelector('[data-testid="autofix-pr-action"]')?.textContent,
    ).toBe('Autofix');
    vi.useRealTimers();
  });

  // 【補足】ホバー抑止中は、待機中の（遅延タイマー中の）表示も既に開いているカードも抑止され、
  // 抑止が解除されれば再びホバーで開けることを確認する。
  it('suppresses queued and existing read-only hover details and restores them', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'readonly-hover',
              displayName: 'Read-only detail',
              workspaceCwd: '/tmp/second',
              createdAt: '2026-01-01T00:00:00.000Z',
            } as DaemonSessionSummary,
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const overrides = {
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    };
    renderSection(overrides, true);
    await flush();
    const row = container.querySelector<HTMLElement>('[role="note"]');
    expect(row).not.toBeNull();
    const hover = () => {
      act(() => {
        row!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(300);
      });
    };
    vi.useFakeTimers();
    hover();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection(overrides, false);
    hover();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    renderSection(overrides, true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection(overrides, false);
    hover();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  // 【補足】展開/折りたたみ状態は localStorage に保存され、次回描画時に復元されることを確認する。
  it('restores and writes the workspace expansion preference', () => {
    writeWorkspaceExpanded(trustedWorkspace.id, false);
    renderSection();

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(readWorkspaceExpanded(trustedWorkspace.id)).toBe(true);
  });

  // 【補足】ソース（default ⇔ channel）を切り替えた後に、切り替え前のリクエストの応答が遅れて届いても、
  // 画面には現在のソースのセッションだけが表示される（古い応答で上書きされない）ことを確認する。
  // 2 つの Promise の resolve 関数を外に取っておき、応答が届く順序をテスト側で制御している。
  it('does not render sessions loaded for the previous source', async () => {
    let resolveChannel: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveChannel = resolve;
      },
    );
    let resolveDefault: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const defaultPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveDefault = resolve;
      },
    );
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    // Switch to the channel source while the default request is still in
    // flight. The catalog store keeps one snapshot per query, so the sources
    // cannot clobber each other.
    //
    // 日本語
    // default のリクエストがまだ処理中のうちに channel ソースへ切り替える。カタログのストアは
    // クエリごとに 1 つのスナップショットを保持するので、ソース同士が互いを上書きすることはない。
    renderSection({ client, expanded: true, sourceType: 'default' });
    renderSection({ client, expanded: true, sourceType: 'channel' });
    expect(container.textContent).not.toContain('Task session');

    // The pre-switch default response settles AFTER the switch; it belongs
    // to the default source's catalog entry and must not clobber the
    // channel list now on screen.
    //
    // 日本語
    // 切り替え前の default の応答が切り替え「後」に届く。これは default ソースのカタログ項目に属するものであり、
    // いま画面に出ている channel の一覧を上書きしてはならない。
    resolveDefault({
      sessions: [
        {
          sessionId: 'task-session',
          displayName: 'Task session',
          sourceType: 'default',
        },
      ],
    });
    await flush();
    expect(container.textContent).not.toContain('Task session');

    resolveChannel({
      sessions: [
        {
          sessionId: 'channel-session',
          displayName: 'Channel session',
          sourceType: 'channel',
        },
      ],
    });
    await flush();
    expect(container.textContent).toContain('Channel session');
  });

  // 【補足】default ソースで読み込みエラーになった後に channel へ切り替えたら、エラー表示を引き継がず、
  // 新しいソースの取得が（ちょうど 1 回）開始されることを確認する。
  // channel 側は永遠に解決しない Promise（`new Promise(() => {})`）にして、取得中の状態を固定している。
  it('does not carry a load error across a source switch', async () => {
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel'
          ? new Promise<{ sessions: DaemonSessionSummary[] }>(() => {})
          : Promise.reject(new Error('tasks unavailable')),
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();
    expect(container.textContent).toContain('Load failed');

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();
    expect(container.textContent).not.toContain('Load failed');
    // The switch must actually initiate the new source's fetch, not leave the
    // section stuck on the failed tasks load.
    //
    // 日本語
    // 切り替えによって新しいソースの取得が実際に開始されなければならない。
    // 失敗した tasks（default）の読み込み状態のままセクションが止まってはならない。
    expect(listWorkspaceSessionsPage).toHaveBeenCalledWith(
      expect.objectContaining({ sourceType: 'channel' }),
    );
    expect(
      listWorkspaceSessionsPage.mock.calls.filter(
        ([options]) =>
          (options as { sourceType?: string } | undefined)?.sourceType ===
          'channel',
      ),
    ).toHaveLength(1);
  });

  // 【補足】新しいソースの初回取得中は「No sessions」（空の通知）を一瞬表示しない（チラつき防止）ことを確認する。
  it('does not flash the empty notice while a fresh source settles', async () => {
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn(
          () => new Promise<{ sessions: DaemonSessionSummary[] }>(() => {}),
        ),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();

    // The new query key's fetch is in flight with no settled page yet, so
    // the section renders nothing instead of "No sessions" for the
    // round-trip.
    //
    // 日本語
    // 新しいクエリキーの取得は処理中で、確定したページがまだ無い。そのため往復の間、
    // セクションは「No sessions」ではなく何も描画しない。
    expect(container.textContent).not.toContain('No sessions');
  });

  // 【補足】プライマリでない（セカンダリ）ワークスペースでも、そのワークスペース自身のチャネルカタログ
  // （workspaceChannelTypes / workspaceChannels）を使ってチャネル種類ごとのセクションに分かれること、
  // channel モードでは組織グループ（ユーザーが作ったグループ）のセクションを出さず、その取得も省略することを確認する。
  it('groups a secondary workspace with its own channel catalog', async () => {
    const listSessionGroups = vi.fn().mockResolvedValue({
      groups: [
        {
          id: 'organization-group',
          name: 'Organization group',
          color: 'blue',
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'ding-session',
              displayName: 'DingTalk secondary',
              sourceType: 'channel',
              sourceId: 'secondary-ding',
              groupId: 'organization-group',
            },
            {
              sessionId: 'feishu-session',
              displayName: 'Feishu secondary',
              sourceType: 'channel',
              sourceId: 'secondary-feishu',
              // Channel mode must keep pinned rows inside their platform
              // section (excludePinned is off for the channel source).
              //
              // 日本語
              // channel モードでは、ピン留めされた行も自分のプラットフォームのセクション内に残す必要がある
              // （channel ソースでは excludePinned が無効）。
              isPinned: true,
            },
          ],
        }),
        listSessionGroups,
        workspaceChannelTypes: vi.fn().mockResolvedValue([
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
        ]),
        workspaceChannels: vi.fn().mockResolvedValue({
          revision: '1',
          instances: {
            'secondary-ding': {
              name: 'secondary-ding',
              config: { type: 'dingtalk' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
            'secondary-feishu': {
              name: 'secondary-feishu',
              config: { type: 'feishu' },
              secrets: {},
              startsWithServe: false,
              runtime: { state: 'connected' },
            },
          },
        }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: { ...trustedWorkspace, primary: false },
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      organizationEnabled: true,
    });
    await flush();

    expect(
      container.querySelector('section[aria-label="DingTalk"]')?.textContent,
    ).toContain('DingTalk secondary');
    expect(
      container.querySelector('section[aria-label="Feishu"]')?.textContent,
    ).toContain('Feishu secondary');
    expect(
      container.querySelector('section[aria-label="Organization group"]'),
    ).toBeNull();
    // Channel mode discards the organization sections, so the catalog fetch
    // must be skipped too, mirroring the sidebar's own org prefetch gates.
    //
    // 日本語
    // channel モードでは組織のセクションを捨てるので、サイドバー自身の組織情報の先読み条件と同様に、
    // グループカタログの取得も省略しなければならない。
    expect(listSessionGroups).not.toHaveBeenCalled();
  });

  // 【補足】セッションのライブ状態（sessionLiveStateEnabled）が有効な場合、グループカタログは
  // 上位で管理される（フェンスされた）カタログを使い、全体の再読み込みトークン（reloadToken）が変わっても
  // このセクションが独自に listSessionGroups を呼んでバイパスしないことを確認する。
  // 【推測】独自取得すると上位の一貫したカタログと食い違う状態が表示されうるため。
  it('never bypasses a fenced group catalog for a global reload token', async () => {
    const listSessionGroups = vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        listSessionGroups,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionLiveStateEnabled: true,
      reloadToken: 0,
    });
    await flush();
    expect(listSessionGroups).not.toHaveBeenCalled();

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionLiveStateEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(listSessionGroups).not.toHaveBeenCalled();
  });

  // 【補足】デーモンの機能（capability）の検出が終わるまでは、旧来方式のカタログ取得（セッション一覧・グループ一覧）を
  // 保留し、sessionCatalogRequestsEnabled が true になってから 1 回ずつ取得することを確認する。
  // 機能が分からないうちに取得すると、後で別方式に切り替わって二重取得になるため。
  it('defers legacy catalog requests until capability discovery completes', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValue({ sessions: [] });
    const listSessionGroups = vi
      .fn()
      .mockResolvedValue({ groups: [], colorOptions: [] });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionCatalogRequestsEnabled: false,
    });
    await flush();
    expect(listWorkspaceSessionsPage).not.toHaveBeenCalled();
    expect(listSessionGroups).not.toHaveBeenCalled();

    renderSection({
      client,
      expanded: true,
      organizationEnabled: true,
      sessionCatalogRequestsEnabled: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(listSessionGroups).toHaveBeenCalledTimes(1);
  });

  // 【補足】チャネルカタログの取得に失敗した場合（console.warn はスパイで黙らせる）、channel のセッションは
  // グループ分けせず平坦に表示し、組織グループへフォールバックしないことを確認する。
  it('renders channel sessions flat while the channel catalog failed to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'ding-session',
              displayName: 'DingTalk session',
              sourceType: 'channel',
              sourceId: 'ding-one',
              groupId: 'organization-group',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [
            {
              id: 'organization-group',
              name: 'Organization group',
              color: 'blue',
              order: 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
        workspaceChannelTypes: vi.fn().mockRejectedValue(new Error('boom')),
        workspaceChannels: vi.fn().mockRejectedValue(new Error('boom')),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      organizationEnabled: true,
    });
    await flush();

    // Without a catalog the channel list is not groupable yet; it must stay
    // flat instead of falling through to organization groups, which would
    // invert the "channel grouping overrides user groups" precedence.
    //
    // 日本語
    // カタログが無いと channel の一覧はまだグループ分けできない。組織グループへ流れ込まず平坦なままにする必要がある。
    // そうしないと「チャネルによるグループ分けがユーザーのグループより優先される」という優先順位が逆転してしまう。
    expect(container.textContent).toContain('DingTalk session');
    expect(
      container.querySelector('section[aria-label="Organization group"]'),
    ).toBeNull();
    warn.mockRestore();
  });

  // 【補足】古い（先に送ったが遅れて届いた）チャネルカタログの応答を無視することを確認する。
  // 1) 1 回目の workspaceChannels は未解決のまま（staleSnapshot）2) reloadToken を変えて再取得すると新しい応答（feishu）が届く
  // 3) その後に古い応答（dingtalk）が届いても、表示は新しい応答のまま変わらない。
  // `mockReturnValueOnce(...).mockResolvedValue(...)` は「1 回目だけ別の値、2 回目以降は既定値」を返すモック設定。
  it('ignores a stale channel catalog response', async () => {
    let resolveStale!: (value: {
      revision: string;
      instances: Record<string, unknown>;
    }) => void;
    const staleSnapshot = new Promise<{
      revision: string;
      instances: Record<string, unknown>;
    }>((resolve) => {
      resolveStale = resolve;
    });
    const workspaceChannelTypes = vi.fn().mockResolvedValue([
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
    ]);
    const workspaceChannels = vi
      .fn()
      .mockReturnValueOnce(staleSnapshot)
      .mockResolvedValue({
        revision: 'new',
        instances: {
          instance: {
            name: 'instance',
            config: { type: 'feishu' },
            secrets: {},
            startsWithServe: false,
          },
        },
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            {
              sessionId: 'channel-session',
              displayName: 'Channel session',
              sourceType: 'channel',
              sourceId: 'instance',
            },
          ],
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes,
        workspaceChannels,
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      reloadToken: 0,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(
      container.querySelector('section[aria-label="Feishu"]'),
    ).not.toBeNull();

    resolveStale({
      revision: 'old',
      instances: {
        instance: {
          name: 'instance',
          config: { type: 'dingtalk' },
        },
      },
    });
    await flush();

    expect(
      container.querySelector('section[aria-label="Feishu"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="DingTalk"]'),
    ).toBeNull();
  });

  // 【補足】チャネルカタログが、セッション一覧のポーリング（10 秒間隔の setInterval）のタイミングで再取得されることを確認する。
  // window.setInterval をスパイして 10_000ms で登録されたコールバックを取り出し、テスト側から直接呼び出して 1 回分の tick を再現する。
  it('refreshes the channel catalog on the session poll tick', async () => {
    const workspaceChannelTypes = vi.fn().mockResolvedValue([
      {
        type: 'dingtalk',
        displayName: 'DingTalk',
        manageable: true,
        fields: [],
      },
    ]);
    const workspaceChannels = vi.fn().mockResolvedValue({
      revision: '1',
      instances: {},
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes,
        workspaceChannels,
      })),
    } as unknown as DaemonClient;
    const setIntervalSpy = vi.spyOn(window, 'setInterval');

    renderSection({
      client,
      expanded: true,
      sourceType: 'channel',
      channelGroupingEnabled: true,
    });
    await flush();
    expect(workspaceChannelTypes).toHaveBeenCalledTimes(1);

    const poll = setIntervalSpy.mock.calls.findLast(
      ([, timeout]) => timeout === 10_000,
    );
    expect(poll).toBeDefined();
    await act(async () => {
      const callback = poll![0];
      expect(callback).toBeTypeOf('function');
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });
    await flush();

    expect(workspaceChannelTypes).toHaveBeenCalledTimes(2);

    // Background tabs skip the tick entirely, matching the sibling pollers.
    // （バックグラウンドのタブでは、兄弟のポーリング処理と同様に、この tick 自体をスキップする。）
    // 【補足】document.visibilityState を 'hidden' に書き換えてバックグラウンドタブを模倣し、再取得が起きないことを確認する。
    const originalVisibility = document.visibilityState;
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    await act(async () => {
      const callback = poll![0];
      if (typeof callback === 'function') callback();
      await Promise.resolve();
    });
    await flush();
    expect(workspaceChannelTypes).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'visibilityState', {
      value: originalVisibility,
      configurable: true,
    });
    setIntervalSpy.mockRestore();
  });
});

// 【補足】セッション一覧の取得・グループ分け・プレビュー件数（最初は 5 件）の展開・再取得の条件を検証する。
describe('WorkspaceSection session loading', () => {
  // 【補足】セッション整理（組織）機能が無くても、スケジュールタスクの実行セッションはタスク名のセクション
  // （data-web-shell-scheduled-task-group 付き）にまとまり、通常のセッションは「Ungrouped」に入ることを確認する。
  it('groups scheduled-task runs without a session-organization capability', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'run-2',
        displayName: 'Review PRs · 08-31 08:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'ordinary',
        displayName: 'Ordinary session',
        sourceType: 'default',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();

    const taskGroup = container.querySelector(
      'section[aria-label="Review PRs"]',
    );
    expect(taskGroup).not.toBeNull();
    expect(
      taskGroup?.querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(taskGroup?.textContent).toContain('Review PRs · 08-31 09:30');
    expect(taskGroup?.textContent).toContain('Review PRs · 08-31 08:30');
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).toContain('Ordinary session');
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).not.toContain('Review PRs ·');
  });

  // 【補足】組織機能が有効な場合でも、スケジュールタスクのセクションが作られることを確認する。
  it('forms the scheduled-task section while organization is enabled', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
      {
        sessionId: 'ordinary',
        displayName: 'Ordinary session',
        sourceType: 'default',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      organizationEnabled: true,
    });
    await flush();

    const taskGroup = container.querySelector(
      'section[aria-label="Review PRs"]',
    );
    expect(taskGroup).not.toBeNull();
    expect(
      taskGroup?.querySelector('[data-web-shell-scheduled-task-group]'),
    ).not.toBeNull();
    expect(
      container.querySelector('section[aria-label="Ungrouped"]')?.textContent,
    ).toContain('Ordinary session');
  });

  // 【補足】ユーザーが手動でグループに入れたスケジュールタスク実行は、自動のタスクセクションではなく手動グループに残ることを確認する
  // （ユーザーの明示的な整理を優先する）。
  it('keeps a manually grouped scheduled-task run under its manual group', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        groupId: 'manual-1',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({
          groups: [{ id: 'manual-1', name: 'My group', color: 'blue' }],
        }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      organizationEnabled: true,
    });
    await flush();

    const manualGroup = container.querySelector(
      'section[aria-label="My group"]',
    );
    expect(manualGroup).not.toBeNull();
    expect(manualGroup?.textContent).toContain('Review PRs · 08-31 09:30');
    expect(
      container.querySelector('[data-web-shell-scheduled-task-group]'),
    ).toBeNull();
  });

  // 【補足】未信頼ワークスペースでは、スケジュールタスク実行もグループ化せず読み取り専用行
  // （aria-label に「Trust to open」= 信頼すれば開ける、の案内付き）として表示することを確認する。
  it('keeps scheduled-task runs read-only in an untrusted workspace', async () => {
    const sessions = [
      {
        sessionId: 'run-1',
        displayName: 'Review PRs · 08-31 09:30',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ] as DaemonSessionSummary[];
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      workspace: untrustedWorkspace,
      expanded: true,
      sourceType: 'default',
    });
    await flush();

    expect(
      container.querySelector('[data-web-shell-scheduled-task-group]'),
    ).toBeNull();
    const note = container.querySelector<HTMLElement>('[role="note"]');
    expect(note).not.toBeNull();
    expect(note?.getAttribute('aria-label')).toContain('Trust to open');
  });

  // 【補足】最初は 5 件だけプレビュー表示し「Show 1 more」で残りを出せること、
  // 一時的な折りたたみ（temporarilyCollapsed、display:none で隠すだけ）では展開状態が保持され、
  // 本当に閉じて（expanded: false）開き直すとプレビュー 5 件に戻ることを確認する。
  it('shows five sessions and resets the expansion after the workspace closes', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({ sessions });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Show 1 more',
    );
    act(() => showMore?.click());
    expect(container.textContent).toContain('Session 6');

    renderSection({ client, expanded: true, temporarilyCollapsed: true });
    await flush();
    expect(
      container
        .querySelector('button[aria-expanded]')
        ?.getAttribute('aria-expanded'),
    ).toBe('false');
    expect(
      container.querySelector<HTMLElement>('[class*="sessions"]')?.style
        .display,
    ).toBe('none');
    expect(container.textContent).toContain('Session 6');
    renderSection({ client, expanded: true });
    await flush();
    expect(
      container.querySelector<HTMLElement>('[class*="sessions"]')?.style
        .display,
    ).not.toBe('none');
    expect(container.textContent).toContain('Session 6');

    renderSection({ client, expanded: false });
    await flush();
    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).not.toContain('Session 6');
  });

  // 【補足】平坦なプレビューは「さらに表示」を押すごとに 10 件ずつ増えること（5 → 15 → 16）、
  // 全件表示されたらボタンが消えることを確認する。
  it('expands the flat preview ten sessions at a time', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({ client, expanded: true });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');
    expect(expandButton()?.textContent).toBe('Show 1 more');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 16');
    expect(expandButton()).toBeUndefined();
  });

  // 【補足】ソース種別（default → channel）が変わると、増やしたプレビュー件数が 5 件に戻ることを確認する。
  it('resets the flat preview when the source type changes', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({ client, expanded: true, sourceType: 'default' });
    await flush();
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');
    expect(container.textContent).not.toContain('Session 16');

    renderSection({ client, expanded: true, sourceType: 'channel' });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  // 【補足】一括展開リクエスト（expansionRequest、「すべて展開」などの操作）を受けると、プレビュー件数がリセットされることを確認する。
  it('resets the flat preview on a bulk expansion request', async () => {
    const sessions = Array.from({ length: 16 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    }));
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    // Uncontrolled (no `expanded` prop) so the bulk request is not short-
    // circuited; the request expands the section.
    //
    // 日本語
    // 非制御（`expanded` prop を渡さない）にして、一括リクエストが途中で打ち切られないようにする。リクエストによってセクションが展開される。
    // 【補足】制御（controlled）コンポーネントは表示状態を親が props で決め、非制御（uncontrolled）は自分の state で持つ。
    renderSection({
      client,
      sourceType: 'default',
      expansionRequest: { scope: 'test-scope', expanded: true },
    });
    await flush();
    expect(container.textContent).toContain('Session 5');
    act(() => expandButton()?.click());
    expect(container.textContent).toContain('Session 15');

    // A fresh request object re-runs the bulk effect while `expanded` stays
    // true, isolating its reset from the collapse/source reset.
    //
    // 日本語
    // 新しいリクエストオブジェクトを渡すと、`expanded` が true のままでも一括処理の effect が再実行される。
    // これにより、折りたたみ/ソース変更によるリセットとは切り分けて、このリセットだけを検証できる。
    renderSection({
      client,
      sourceType: 'default',
      expansionRequest: { scope: 'test-scope', expanded: true },
    });
    await flush();
    expect(container.textContent).toContain('Session 5');
    expect(container.textContent).not.toContain('Session 6');
    expect(expandButton()?.textContent).toBe('Show 10 more');
  });

  // 【補足】名前の編集中の行（editingSessionId）は、再取得で並び順が変わってプレビュー（5 件）の範囲外へ押し出されても
  // マウントされたまま残ることを確認する。アンマウントされると入力途中の下書き（typed draft）が失われてしまうため。
  it('keeps the edited row mounted when a refresh reorders it past the preview', async () => {
    const sessions = Array.from({ length: 6 }, (_, index) => ({
      sessionId: `session-${index + 1}`,
      displayName: `Session ${index + 1}`,
      workspaceCwd: trustedWorkspace.cwd,
    })) as DaemonSessionSummary[];
    const makeSessionClient = (ordered: DaemonSessionSummary[]) =>
      ({
        workspaceByCwd: vi.fn(() => ({
          workspaceGit,
          listWorkspaceSessionsPage: vi
            .fn()
            .mockResolvedValue({ sessions: ordered }),
          listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        })),
      }) as unknown as DaemonClient;
    const renderSession = (session: DaemonSessionSummary) =>
      session.sessionId === 'session-5' ? (
        <input
          key={session.sessionId}
          data-testid="rename-draft"
          defaultValue="typed draft"
        />
      ) : (
        <div key={session.sessionId}>{session.displayName}</div>
      );

    renderSection({
      client: makeSessionClient(sessions),
      expanded: true,
      editingSessionId: 'session-5',
      renderSession,
    });
    await flush();
    expect(
      container.querySelector('[data-testid="rename-draft"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Session 6');

    // Another session's activity moves ahead of the edited row, pushing it
    // past the five-row preview on the next catalog refresh.
    //
    // 日本語
    // 別のセッションの動きで編集中の行より前に並ぶセッションが増え、次のカタログ更新で
    // 編集中の行が 5 行のプレビューの外へ押し出される。
    renderSection({
      client: makeSessionClient([
        sessions[5]!,
        sessions[0]!,
        sessions[1]!,
        sessions[2]!,
        sessions[3]!,
        sessions[4]!,
      ]),
      expanded: true,
      editingSessionId: 'session-5',
      renderSession,
    });
    await flush();

    expect(container.textContent).toContain('Session 6');
    expect(
      container.querySelector('[data-testid="rename-draft"]'),
    ).not.toBeNull();
  });

  // 【補足】展開中のワークスペースが信頼を失った（trusted: true → false）とき、カタログを再取得して
  // 読み取り専用の一覧に切り替えることを確認する。信頼状態で取得した情報をそのまま使い続けないため。
  it('refreshes the catalog when an expanded workspace loses trust', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-1',
            displayName: 'Trusted session',
          } as DaemonSessionSummary,
        ],
      })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-2',
            displayName: 'Read-only session',
          } as DaemonSessionSummary,
        ],
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const trustedSecondary = { ...untrustedWorkspace, trusted: true };

    renderSection({
      workspace: trustedSecondary,
      client,
      expanded: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Trusted session');

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Read-only session');
  });

  // 【補足】保持されていた読み取り専用のカタログも、セクションを閉じて開き直したときに再取得されることを確認する。
  it('refreshes a retained read-only catalog when the section reopens', async () => {
    const listWorkspaceSessionsPage = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-1',
            displayName: 'Initial session',
          } as DaemonSessionSummary,
        ],
      })
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'session-2',
            displayName: 'Updated session',
          } as DaemonSessionSummary,
        ],
      });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Initial session');

    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: false,
    });
    await flush();
    renderSection({
      workspace: untrustedWorkspace,
      client,
      expanded: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Updated session');
  });

  // 【補足】ライブ状態（sessionLiveStateEnabled、デーモンからのリアルタイム通知で一覧を最新に保つ仕組み）が
  // 鮮度を管理している場合は、開き直しても保持済みカタログを再取得しない（無駄なリクエストを避ける）ことを確認する。
  it('does not refresh a retained catalog when live-state owns freshness', async () => {
    const listWorkspaceSessionsPage = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-1',
          displayName: 'Initial session',
        } as DaemonSessionSummary,
      ],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({ client, expanded: true });
    await flush();
    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);

    renderSection({
      client,
      expanded: false,
      sessionLiveStateEnabled: true,
    });
    await flush();
    renderSection({
      client,
      expanded: true,
      sessionLiveStateEnabled: true,
    });
    await flush();

    expect(listWorkspaceSessionsPage).toHaveBeenCalledTimes(1);
  });
});

// 【補足】ホバーカード内の git 要約（ブランチ名・変更数・スタッシュ数）の取得タイミングを検証する。
// git 状態の取得はデーモン側で git コマンドを走らせる重い処理なので、必要なときだけ行う設計になっている。
describe('WorkspaceSection Git summary', () => {
  // 【補足】手順:
  // 1. カードが閉じている間は、ウィンドウのフォーカスや 60 秒経過があっても git を読まない
  // 2. カードを開くと 1 回読み、「6 modified · 11 stashed」のような平文の要約を表示する（git 操作が未接続なので行はボタンにならない）
  // 3. 開いている間はフォーカス復帰や定期更新で再取得される（合計 3 回）
  // 4. カードを閉じた後は再び読まなくなる
  it('reads Git only while hover details are visible and shows plain summary text', async () => {
    const client = makeOverviewClient();
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 6,
      stashCount: 11,
      computedAt: 1,
    });
    renderSection({ client, overviewEnabled: true });
    await flush();
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
    vi.useRealTimers();
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceGit).toHaveBeenCalledOnce();
    expect(dialog.textContent).toContain('6 modified · 11 stashed');
    expect(
      dialog.querySelector('[title="6 modified · 11 stashed"]'),
    ).not.toBeNull();
    const branchRow = Array.from(dialog.querySelectorAll('div')).find(
      (row) => row.textContent === 'main6 modified · 11 stashed',
    );
    expect(branchRow).toBeDefined();
    expect(branchRow?.querySelector('button')).toBeNull();
    expect(gitChip()).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).toHaveBeenCalledTimes(3);
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    workspaceGit.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceGit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // 【補足】カードを閉じた後に遅れて届いた git の読み取り結果も破棄せず保持し、次にカードを開いたとき
  // （その回の読み取りがまだ処理中でも）保持済みの結果（late-branch）をすぐ表示することを確認する。
  it('keeps a Git read that settles after the hover details close', async () => {
    let resolveRead!: (status: { branch: string }) => void;
    workspaceGit.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    const dialog = await openDetailsDialog(true);
    // Close before the blocking read settles.
    // （ブロックしている読み取りが完了する前に閉じる。）
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => {
      resolveRead({ branch: 'late-branch' });
    });
    // The next open repaints the retained snapshot while its own read is
    // still in flight.
    //
    // 日本語
    // 次に開いたときは、その回の読み取りがまだ処理中の間、保持しておいたスナップショットで再描画する。
    workspaceGit.mockReturnValueOnce(new Promise(() => {}));
    const headerRow = container.querySelector<HTMLElement>(
      '[class*="headerRow"]',
    );
    await act(async () => {
      headerRow?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const reopened = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(reopened).not.toBeNull();
    expect(reopened!.textContent).toContain('late-branch');
    vi.useRealTimers();
  });

  // 【補足】ホバーによる読み取りとフォーカスによる読み取りが重なった場合、後から開始した（新しい）結果を採用し、
  // 先に開始した古い読み取りが後で完了しても上書きしないことを確認する（競合状態 race condition の対策）。
  it('keeps the newer Git snapshot when hover and focus reads overlap', async () => {
    let resolveOlder!: (status: { branch: string }) => void;
    workspaceGit
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOlder = resolve;
        }),
      )
      .mockResolvedValueOnce({ branch: 'newer-branch' });
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    const dialog = await openDetailsDialog(true);
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(workspaceGit).toHaveBeenCalledTimes(2);
    await act(async () => resolveOlder({ branch: 'older-branch' }));
    expect(dialog.textContent).toContain('newer-branch');
    expect(dialog.textContent).not.toContain('older-branch');
  });

  // 【補足】it.each は同じテストを複数の入力で繰り返す（JUnit の @ParameterizedTest に相当）。`$cwd` はテスト名に値を埋め込む書式。
  // 未信頼ワークスペースや、実在のパスでない合成ワークスペース（cwd が 'Project' のような名前だけ）では
  // git の問い合わせを一切しないことを確認する（未信頼フォルダーで git を実行させない安全策）。
  it.each([untrustedWorkspace, { ...trustedWorkspace, cwd: 'Project' }])(
    'does not query untrusted or synthetic workspaces: $cwd',
    async (workspace) => {
      renderSection({
        workspace,
        overviewEnabled: true,
        overviewMenuOpen: true,
        gitBranchWanted: true,
      });
      await flush();
      expect(workspaceGit).not.toHaveBeenCalled();
    },
  );
});

// 【補足】git 操作（差分表示・コミット）が接続されているとき、ブランチ行がブランチピッカーの入口になることを検証する。
// このファイルでは BranchPickerPopover はモックせず本物を使う（データ取得は上の pickerWorkspaceClient のモック経由）。
describe('WorkspaceSection Git picker entry', () => {
  // 【補足】ブランチ行を取り出すヘルパーと、カードを開いて git 読み取りの結果を反映させるヘルパー。
  function gitRow(): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      '[data-web-shell-workspace-git]',
    );
  }

  async function showBranchRow(): Promise<HTMLElement> {
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await Promise.resolve();
    });
    return dialog;
  }

  // 【補足】git 操作が接続されるとブランチ行がボタンになり（aria-label にブランチと変更概要、右向き矢印アイコン付き）、
  // 行を表示しただけでは差分/コミットのコールバックが呼ばれないことを確認する。
  it('turns the branch row into the picker trigger when Git is wired', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    const onOpenGitDiff = vi.fn();
    const onOpenCommit = vi.fn();
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff,
      onOpenCommit,
    });
    const dialog = await showBranchRow();

    const row = gitRow();
    expect(row).not.toBeNull();
    expect(row?.tagName).toBe('BUTTON');
    expect(row?.getAttribute('aria-label')).toBe(
      'Current Git branch: main — 2 modified',
    );
    expect(row?.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    // The severity dot rides the row regardless of the picker.
    // （重要度を示すドットは、ピッカーの有無に関係なく行に付く。）
    expect(
      dialog.querySelector('[class*="sessionDetailsGitDot"]'),
    ).not.toBeNull();
    // Neither callback fires merely from pressing the row: the picker owns
    // the actions, so only opening it counts.
    //
    // 日本語
    // 行を押しただけではどちらのコールバックも呼ばれない: 操作はピッカーが持っているので、数に入るのはピッカーを開くことだけ。
    expect(onOpenGitDiff).not.toHaveBeenCalled();
    expect(onOpenCommit).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // 【補足】ポインターが詳細カードからブランチ行を経てピッカーのレイヤーへ移った後、Escape を押すと
  // 最前面のピッカーが閉じ、それに続いて詳細カードも閉じることを確認する。
  it('collapses the details when the pointer crosses onto the picker layer', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    const row = gitRow()!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    const contents = document.querySelectorAll('[data-slot="popover-content"]');
    const picker = contents[contents.length - 1] as HTMLElement;
    expect(picker).not.toBe(details);

    // The sequence a browser sends. First the pointer arrives on the row from
    // the details content, so the collapse below can only come from the row's
    // own leave; then it crosses onto the picker layer, naming the picker node
    // as the relatedTarget. React computes enter/leave over the React tree, so
    // that leave must land on the row — the details content never sees it.
    //
    // 日本語
    // ブラウザが送るイベントの順序を再現する。まずポインターが詳細カードの内容からブランチ行に入るので、
    // 後で起きる折りたたみは行自身の leave からしか起こりえない。次にピッカーのレイヤーへ移り、
    // relatedTarget としてピッカーのノードを指定する。React は enter/leave を React のツリー上で計算するため、
    // その leave は行に届く必要があり、詳細カードの内容がそれを受け取ることはない。
    // 【補足】ピッカーはポータルで別の DOM に描画されても、React のツリー上はカードの子孫として扱われる点に注意。
    await act(async () => {
      details.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: row }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, relatedTarget: picker }),
      );
      picker.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, relatedTarget: row }),
      );
      await Promise.resolve();
    });

    // Escape dismisses the topmost layer (the picker); the details follow.
    // （Escape は最前面のレイヤー（ピッカー）を閉じ、詳細カードもそれに続いて閉じる。）
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(details.isConnected).toBe(false);
    vi.useRealTimers();
  });

  // 【補足】キーボード操作でピッカーを開いて閉じ、詳細カードごと消えたとき、キーボードフォーカスが
  // ワークスペースの見出し（フォルダー）ボタンへ戻ることを確認する。フォーカスが body に落ちると
  // キーボード利用者が現在位置を見失うため。
  it('hands keyboard focus back to the folder row when the picker collapses the details', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    const row = gitRow()!;
    const folderButton = container.querySelector<HTMLElement>(
      '[class*="headerRow"] button',
    )!;
    // Keyboard path: the row is focused, no pointer ever touches it.
    // （キーボード操作の経路: 行にフォーカスがあり、ポインターは一度も触れない。）
    await act(async () => {
      row.focus();
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(
      document.querySelectorAll('[data-slot="popover-content"]').length,
    ).toBe(2);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(details.isConnected).toBe(false);
    // Both the row and the picker's own field unmount with the details, and
    // Radix cannot restore focus (this popover is anchored, not triggered).
    //
    // 日本語
    // 行もピッカー自身の入力欄も詳細カードと一緒にアンマウントされ、Radix はフォーカスを復元できない
    // （このポップオーバーはトリガーではなくアンカーに紐付けて開いているため）。
    // 【補足】そのため WorkspaceSection 側で見出しのボタンへフォーカスを戻している。
    expect(document.activeElement).toBe(folderButton);
    vi.useRealTimers();
  });

  // 【補足】ブランチ行から本物のピッカーが入れ子のレイヤーとして開き（開いた時点で初めてブランチ一覧を取得する）、
  // その際に詳細カードが閉じられないことを確認する。
  it('opens the real picker as a nested layer from the branch row', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({
      client: makeOverviewClient(),
      overviewEnabled: true,
      onOpenGitDiff: vi.fn(),
      onOpenCommit: vi.fn(),
    });
    const details = await showBranchRow();
    expect(workspaceGitBranches).not.toHaveBeenCalled();

    await act(async () => {
      gitRow()!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(workspaceGitBranches).toHaveBeenCalled();
    expect(
      document.querySelector(
        'input[placeholder="Search for branches and actions"]',
      ),
    ).not.toBeNull();
    // Opening the picker must not tear the details down with it. Assert on the
    // node captured before the picker existed: every popover content carries
    // role="dialog", so a fresh query could match the picker's own layer.
    //
    // 日本語
    // ピッカーを開いても、詳細カードを道連れに閉じてはならない。ピッカーが存在する前に取得しておいたノードで検証する:
    // ポップオーバーの内容はどれも role="dialog" を持つので、改めて検索するとピッカー自身のレイヤーに一致しかねない。
    expect(details.isConnected).toBe(true);
    vi.useRealTimers();
  });

  // 【補足】未信頼ワークスペースや合成ワークスペースでは、git 操作が渡されていてもブランチ行をボタンにしない（平文の要約のまま）。
  it.each([untrustedWorkspace, { ...trustedWorkspace, cwd: 'Project' }])(
    'leaves the branch row a plain summary without a real trusted workspace: $cwd',
    async (workspace) => {
      workspaceGit.mockResolvedValue({
        v: 2,
        workspaceCwd: '/tmp/project',
        branch: 'main',
        unstaged: 2,
        computedAt: 1,
      });
      renderSection({
        workspace,
        client: makeOverviewClient(),
        overviewEnabled: true,
        onOpenGitDiff: vi.fn(),
        onOpenCommit: vi.fn(),
      });
      await showBranchRow();
      expect(gitRow()).toBeNull();
      vi.useRealTimers();
    },
  );

  // 【補足】git 操作（onOpenGitDiff / onOpenCommit）が渡されていなければ、ブランチ行は平文の要約のままであることを確認する。
  it('leaves the branch row a plain summary when Git is not wired', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
      unstaged: 2,
      computedAt: 1,
    });
    renderSection({ client: makeOverviewClient(), overviewEnabled: true });
    await showBranchRow();
    expect(gitRow()).toBeNull();
    vi.useRealTimers();
  });
});

// 【補足】isAbsolutePath()（WorkspaceSection.tsx からエクスポートされる補助関数）のテスト。
// Unix（/x）、Windows（C:\x）、UNC（\\server\share）の絶対パスを受け入れ、相対パスや名前だけの文字列を拒否する。
// 実在のパスかどうかで「合成ワークスペース」を判別し、git や概要の取得を行うか決めるのに使われる。
describe('isAbsolutePath', () => {
  it('accepts unix, Windows and UNC absolute paths and rejects relative ones', async () => {
    const { isAbsolutePath } = await import('./WorkspaceSection');
    expect(isAbsolutePath('/x')).toBe(true);
    expect(isAbsolutePath('C:\\x')).toBe(true);
    expect(isAbsolutePath('\\\\server\\share')).toBe(true);
    expect(isAbsolutePath('relative/path')).toBe(false);
    expect(isAbsolutePath('name')).toBe(false);
  });
});

// 【補足】ワークスペース概要（MCP・Skills などの件数）の取得条件と表示内容を検証する。
// 取得はデーモンへのリクエストを伴うので、表示する場所が無いときや対象が無効なときは取得しないことが重要。
describe('WorkspaceSection overview', () => {
  // 【補足】独自のヘッダー描画（renderHeader）で概要の表示先が隠れている間は何も取得せず、
  // 既定のヘッダーに戻して詳細カードを開くと 1 回取得することを確認する。
  it('fetches nothing while a custom header renderer hides every consumer', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderHeader: () => <span>custom header</span>,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();

    // The default header fetches once its details are opened.
    // （既定のヘッダーでは、詳細カードを開いた時点で取得する。）
    renderSection({ client, expanded: true, overviewEnabled: true });
    await openDetailsDialog();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
  });

  // 【補足】実在のパスを持たない合成ワークスペースでは、概要を取得せずパス行も表示しないことを確認する。
  it('fetches nothing and shows no path for a synthetic workspace without a real cwd', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      workspace: { ...trustedWorkspace, id: 'synthetic', cwd: 'My Project' },
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  // 【補足】行を折りたたんでも、最後に取得したセッション数（合計 2・実行中 1）を詳細カードに表示し続けることを確認する。
  it('keeps the last session counts while the row is collapsed', async () => {
    const client = makeOverviewClient([
      {
        sessionId: 'a',
        workspaceCwd: '/tmp/other',
        displayName: 'Running',
        hasActivePrompt: true,
      },
      { sessionId: 'b', workspaceCwd: '/tmp/other', displayName: 'Idle' },
    ]);
    const workspace = {
      ...untrustedWorkspace,
      trusted: true,
      id: 'other',
      cwd: '/tmp/other',
    };
    renderSection({ client, workspace, expanded: true, overviewEnabled: true });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('2');
    expect(sessionCount('Running')).toBe('1');

    renderSection({
      client,
      workspace,
      expanded: false,
      overviewEnabled: true,
    });
    await flush();
    expect(sessionCount('Total')).toBe('2');
  });

  // 【補足】概要機能（overviewEnabled）が無効なら、MCP 等の取得もセッション数・パスの表示もしないことを確認する。
  it('shows no counts or path when the overview is disabled', async () => {
    const client = makeOverviewClient([
      { sessionId: 'a', workspaceCwd: '/tmp/project', hasActivePrompt: true },
    ]);
    renderSection({ client, expanded: true });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(sessionCounts()).toBeNull();
    expect(
      document.querySelector('[data-web-shell-workspace-path]'),
    ).toBeNull();
  });
});

// 【補足】ソース（default ⇔ channel）切り替え時のセッション数表示を検証する。
describe('WorkspaceSection counts across a source switch', () => {
  // 【補足】新しいソースの読み込み中は件数を出さず、読み込み後は新しいソースの件数を出し、
  // 折りたたんでもアクティブなソースの最後の件数を保持することを確認する。
  it('shows no counts while the new source is still loading', async () => {
    let resolveChannel: (page: {
      sessions: DaemonSessionSummary[];
    }) => void = () => {};
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      (resolve) => {
        resolveChannel = resolve;
      },
    );
    const defaultPage = Promise.resolve({
      sessions: [
        { sessionId: 'a', workspaceCwd: '/tmp/other', hasActivePrompt: true },
        { sessionId: 'b', workspaceCwd: '/tmp/other' },
        { sessionId: 'c', workspaceCwd: '/tmp/other' },
      ] as DaemonSessionSummary[],
    });
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const workspace = { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' };

    renderSection({
      client,
      workspace,
      expanded: true,
      overviewEnabled: true,
      sourceType: 'default',
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3');
    expect(sessionCount('Running')).toBe('1');

    // The channel query starts without a page: stale default counts above an
    // empty channel list would mislead, so the popover shows none.
    //
    // 日本語
    // channel のクエリはページが無い状態から始まる: 空の channel 一覧の上に古い default の件数を出すと誤解を招くので、
    // ポップオーバーは件数を何も表示しない。
    renderSection({
      client,
      workspace,
      expanded: true,
      overviewEnabled: true,
      sourceType: 'channel',
    });
    await flush();
    expect(sessionCounts()).toBeNull();

    resolveChannel({
      sessions: [
        { sessionId: 'x', workspaceCwd: '/tmp/other', sourceType: 'channel' },
      ] as DaemonSessionSummary[],
    });
    await flush();
    expect(sessionCount('Total')).toBe('1');

    // Collapsing keeps the last counts of the active source.
    // （折りたたんでも、アクティブなソースの最後の件数は保持される。）
    renderSection({
      client,
      workspace,
      expanded: false,
      overviewEnabled: true,
      sourceType: 'channel',
    });
    await flush();
    expect(sessionCount('Total')).toBe('1');
  });
});

// 【補足】「フォルダーを開く」「ターミナルを開く」（ローカル環境で開く操作）を表示する条件を検証する。
describe('WorkspaceSection local-open gates', () => {
  // 【補足】信頼済みで実在のパスを持つワークスペースだけにボタンを出し（クリックで cwd が渡る）、
  // 未信頼ワークスペースには出さないことを確認する（未信頼フォルダーをローカルで開かせない安全策）。
  it('shows the open-locally buttons only for a trusted workspace with a real path', async () => {
    const onOpenPathLocally = vi.fn().mockResolvedValue(undefined);
    const onOpenTerminalLocally = vi.fn().mockResolvedValue(undefined);
    renderSection({
      client: makeOverviewClient(),
      expanded: true,
      overviewEnabled: true,
      onOpenPathLocally,
      onOpenTerminalLocally,
    });
    await flush();
    const details = await openDetailsDialog();
    const folderButton = details.querySelector(
      '[data-web-shell-open-workspace-folder]',
    );
    expect(folderButton).not.toBeNull();
    expect(
      details.querySelector('[data-web-shell-open-workspace-terminal]'),
    ).not.toBeNull();
    await act(async () => {
      folderButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOpenPathLocally).toHaveBeenCalledWith('/tmp/project');

    // Untrusted rows get no local-open surface.
    // （未信頼の行には、ローカルで開くための UI を一切出さない。）
    renderSection({
      client: makeOverviewClient(),
      workspace: untrustedWorkspace,
      expanded: true,
      overviewEnabled: true,
      onOpenPathLocally,
      onOpenTerminalLocally,
    });
    await flush();
    const lockedDetails = await openDetailsDialog();
    expect(
      lockedDetails.querySelector('[data-web-shell-open-workspace-folder]'),
    ).toBeNull();
    expect(
      lockedDetails.querySelector('[data-web-shell-open-workspace-terminal]'),
    ).toBeNull();
  });
});

// 【補足】概要や git 情報の取得を行う条件（ゲート）を検証する。
describe('WorkspaceSection overview gates', () => {
  // 【補足】未信頼ワークスペースにはファセット（MCP 等）を一切問い合わせないことを確認する。
  it('never asks an untrusted workspace for facets', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      workspace: untrustedWorkspace,
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  // 【補足】ヘッダーの操作（headerActions）がブランチ名を必要としていても（gitBranchWanted）、
  // メニューが開く（overviewMenuOpen）までは git を読まず、開いた後に読み取ったブランチ名が
  // headerActions の第 2 引数 context.gitBranch で渡されることを確認する。
  it('reads git for header actions only after the menu opens', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const headerActions = vi.fn(() => null);
    renderSection({
      client: makeOverviewClient(),
      headerActions,
      gitBranchWanted: true,
    });
    await flush();
    expect(workspaceGit).not.toHaveBeenCalled();
    renderSection({
      client: makeOverviewClient(),
      headerActions,
      gitBranchWanted: true,
      overviewMenuOpen: true,
    });
    await flush();
    expect(workspaceGit).toHaveBeenCalled();
    const branches = headerActions.mock.calls.map(
      ([, context]) => context.gitBranch,
    );
    expect(branches).toContain('main');
    // Git metadata is rendered in the hover summary, not in the header.
    // （git のメタ情報はヘッダーではなく、ホバー時の要約に表示する。）
    expect(gitChip()).toBeNull();
  });

  // 【補足】ブランチ名を読むヘッダー操作が無ければ（gitBranchWanted 未指定）、git のポーリングを行わないことを確認する。
  it('skips the git poll when no header action reads the branch', async () => {
    workspaceGit.mockResolvedValue({
      v: 2,
      workspaceCwd: '/tmp/project',
      branch: 'main',
    });
    const headerActions = vi.fn(() => null);
    renderSection({ client: makeOverviewClient(), headerActions });
    await flush();
    expect(workspaceGit).not.toHaveBeenCalled();
    expect(headerActions).toHaveBeenCalled();
  });

  // 【補足】件数を親（サイドバー）が管理する場合（sessionStats prop）、その件数を表示し、
  // 親の件数がまだ無い（null = 読み込み中）間は古い件数で埋めず何も出さないことを確認する。
  it('shows no counts while parent-owned stats are loading', async () => {
    const client = makeOverviewClient();
    // Production wiring for the primary row: the sidebar lists its sessions
    // itself, so the section renders none and owns no catalog query.
    //
    // 日本語
    // プライマリ行の本番での接続方法: サイドバーが自分でセッションを一覧表示するので、
    // このセクションはセッションを描画せず（renderSessions: false）、カタログのクエリも持たない。
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderSessions: false,
      sessionStats: { total: 4, running: 1, attention: 2, truncated: true },
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Attention')).toBe('2');
    expect(sessionCount('Running')).toBe('1');
    expect(sessionCount('Total')).toBe('4+');
    expect(sessionCounts()?.getAttribute('aria-label')).toBe(
      '2 sessions waiting for you · 1 running session · 4+ sessions',
    );
    // A source switch: the sidebar has no page for the new source yet, and
    // the retained counts must not fill the gap.
    //
    // 日本語
    // ソースが切り替わった: サイドバーには新しいソースのページがまだ無く、保持していた件数でその空白を埋めてはならない。
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderSessions: false,
      sessionStats: null,
    });
    await flush();
    expect(sessionCounts()).toBeNull();
  });

  // 【補足】取得した概要スナップショットが headerActions の context.overview として渡されることを確認する。
  it('passes the overview snapshot to the header actions', async () => {
    const headerActions = vi.fn(() => null);
    renderSection({
      client: makeOverviewClient(),
      expanded: true,
      overviewEnabled: true,
      headerActions,
    });
    await openDetailsDialog();
    await flush();
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
  });
});

// 【補足】折りたたみ中にグローバルなソースが切り替わった場合の、保持済み件数の扱いを検証する。
describe('WorkspaceSection retained counts across a source switch', () => {
  // 【補足】折りたたみ中にソースが切り替わったら、前のソースの件数は捨てて表示しない。
  // 元のソースに戻すと、そのソースがまだ持っている件数（3）が復元されることを確認する。
  it('drops counts retained for a previous source while collapsed', async () => {
    const channelPage = new Promise<{ sessions: DaemonSessionSummary[] }>(
      () => {},
    );
    const defaultPage = Promise.resolve({
      sessions: [
        { sessionId: 'a', workspaceCwd: '/tmp/other' },
        { sessionId: 'b', workspaceCwd: '/tmp/other' },
        { sessionId: 'c', workspaceCwd: '/tmp/other' },
      ] as DaemonSessionSummary[],
    });
    const listWorkspaceSessionsPage = vi.fn(
      (options?: { sourceType?: string }) =>
        options?.sourceType === 'channel' ? channelPage : defaultPage,
    );
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    const workspace = { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' };
    const render = (expanded: boolean, sourceType: string) =>
      renderSection({
        client,
        workspace,
        expanded,
        overviewEnabled: true,
        sourceType,
      });

    render(true, 'default');
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3');
    render(false, 'default');
    await flush();
    expect(sessionCount('Total')).toBe('3');
    // The global source switches while the row stays collapsed: the default
    // source's counts no longer describe the active source.
    //
    // 日本語
    // 行が折りたたまれたままグローバルなソースが切り替わる: default ソースの件数はもはやアクティブなソースを表していない。
    render(false, 'channel');
    await flush();
    expect(sessionCounts()).toBeNull();
    // Switching back restores the counts that source still owns.
    // （元のソースに戻すと、そのソースがまだ保持している件数が復元される。）
    render(false, 'default');
    await flush();
    expect(sessionCount('Total')).toBe('3');
  });
});

// 【補足】Issue #10391 の回帰テスト: ピン留めされたセッションがグループの件数・表示から消えてしまう不具合。
// excludePinned: true は「ピン留めセッションは別の『ピン留め』欄に出すので通常一覧から除く」という設定。
describe('WorkspaceSection pinned group members (issue #10391)', () => {
  // 【補足】「Design」グループを 1 つ持つ組織機能付きのクライアントを作るヘルパー。
  function makeOrganizationClient(
    sessions: Array<Partial<DaemonSessionSummary>>,
  ): DaemonClient {
    return {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({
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
        }),
      })),
    } as unknown as DaemonClient;
  }

  // 【補足】ピン留めされたグループメンバーも、グループのセクションと件数（· 1）に含まれ、「Ungrouped」に落ちないことを確認する。
  it('keeps pinned members in their group section and count', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'plain-session',
          displayName: 'Plain session',
          groupId: null,
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    // The reported symptom: a group whose members are all pinned rendered
    // `· 0`, visually identical to lost memberships.
    //
    // 日本語
    // 報告された症状: メンバー全員がピン留めされたグループが `· 0` と表示され、所属が失われた場合と見た目で区別がつかなかった。
    expect(groupSection?.textContent).toContain('· 1');
    expect(groupSection?.textContent).toContain('Pinned member');

    // Pinned members keep their group and must not fall into Ungrouped.
    // （ピン留めされたメンバーもグループに所属したままで、Ungrouped に落ちてはならない。）
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned member');
  });

  // 【補足】ピン留めされた行をグループに引き上げても、ピン留めされていないメンバーも引き続き表示される（件数 · 2）ことを確認する。
  it('still renders unpinned members when pinned rows are lifted into the group', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'active-member',
          displayName: 'Active member',
          groupId: 'design-group',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection?.textContent).toContain('· 2');
    expect(groupSection?.textContent).toContain('Active member');
    expect(groupSection?.textContent).toContain('Pinned member');
    // Every session belongs to the group, so no Ungrouped bucket renders.
    // （全セッションがグループに属しているので、Ungrouped の枠は描画されない。）
    expect(
      container.querySelector('section[aria-label="Ungrouped"]'),
    ).toBeNull();
  });

  // 【補足】全セッションがピン留めされていても、「No sessions」ではなくグループのセクションを描画することを確認する。
  it('renders group sections instead of the empty label when every session is pinned', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    // Every session is a pinned group member, so the pinned-filtered list is
    // empty; the grouped view must still render the member instead of the
    // empty label.
    //
    // 日本語
    // 全セッションがピン留めされたグループメンバーなので、ピン留めを除いた一覧は空になる。
    // それでもグループ表示では、空のラベルではなくそのメンバーを描画しなければならない。
    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    expect(groupSection?.textContent).toContain('\u00b7 1');
    expect(groupSection?.textContent).toContain('Pinned member');
    expect(container.textContent ?? '').not.toContain('No sessions');
  });

  // 【補足】検索語にピン留めメンバーだけが一致する場合、そのメンバーはグループ内に残り、一致しないメンバーは消えることを確認する。
  it('keeps a pinned member in its group while searching matches only it', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-member',
          displayName: 'Pinned member',
          groupId: 'design-group',
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'active-member',
          displayName: 'Active member',
          groupId: 'design-group',
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
      searchQuery: 'pinned',
    });
    await flush();

    // The query matches only the pinned member, so group items must derive
    // from the search-filtered list: it stays in its group while the
    // non-matching member disappears.
    //
    // 日本語
    // 検索語に一致するのはピン留めメンバーだけなので、グループの項目は検索で絞り込んだ一覧から作る必要がある:
    // ピン留めメンバーはグループに残り、一致しないメンバーは消える。
    const groupSection = container.querySelector<HTMLElement>(
      'section[aria-label="Design"]',
    );
    expect(groupSection).not.toBeNull();
    expect(groupSection?.textContent).toContain('\u00b7 1');
    expect(groupSection?.textContent).toContain('Pinned member');
    expect(groupSection?.textContent ?? '').not.toContain('Active member');
  });

  // 【補足】グループに属さないピン留めセッションは「Ungrouped」に入らない（「ピン留め」欄と重複表示しない）ことを確認する。
  it('keeps a group-less pinned session out of the Ungrouped section', async () => {
    renderSection({
      client: makeOrganizationClient([
        {
          sessionId: 'pinned-free',
          displayName: 'Pinned free',
          groupId: null,
          isPinned: true,
          pinnedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          sessionId: 'plain-session',
          displayName: 'Plain session',
          groupId: null,
        },
      ] as Array<Partial<DaemonSessionSummary>>),
      expanded: true,
      organizationEnabled: true,
      excludePinned: true,
    });
    await flush();

    // `ungrouped` derives from the pinned-filtered list, so the group-less
    // pinned session never duplicates the Pinned section inside Ungrouped.
    //
    // 日本語
    // `ungrouped` はピン留めを除いた一覧から作られるので、グループに属さないピン留めセッションが
    // Ungrouped の中で「ピン留め」欄と重複することはない。
    const ungrouped = container.querySelector<HTMLElement>(
      'section[aria-label="Ungrouped"]',
    );
    expect(ungrouped).not.toBeNull();
    expect(ungrouped?.textContent).toContain('\u00b7 1');
    expect(ungrouped?.textContent).toContain('Plain session');
    expect(ungrouped?.textContent ?? '').not.toContain('Pinned free');
  });
});

// 【補足】会話内容の全文検索（content search）を検証する。セッション名だけでなく会話内容にも一致を探すため、
// デーモンの searchWorkspaceSessions API を呼び、一致箇所の抜粋（snippet）を行に表示する。
describe('WorkspaceSection content search', () => {
  // 【補足】セッション一覧と検索結果を指定できるモッククライアントを作るヘルパー。
  function makeSearchClient(input: {
    sessions: Array<Partial<DaemonSessionSummary>>;
    searchResults: DaemonSessionSearchResult;
  }): DaemonClient & {
    searchWorkspaceSessions: ReturnType<typeof vi.fn>;
  } {
    const searchWorkspaceSessions = vi
      .fn()
      .mockResolvedValue(input.searchResults);
    const client = {
      searchWorkspaceSessions,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi
          .fn()
          .mockResolvedValue({ sessions: input.sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    };
    return client as unknown as DaemonClient & {
      searchWorkspaceSessions: ReturnType<typeof vi.fn>;
    };
  }

  // The content search debounces 300ms before hitting the daemon.
  // 日本語
  // 内容検索は、デーモンへ問い合わせる前に 300ms のデバウンス（debounce、入力が落ち着くまで待つ）を挟む。
  // 【補足】ここでは実タイマーで 350ms 待ち、デバウンス後の検索が確実に走るようにしている。
  async function advanceSearchDebounce(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
  }

  // 【補足】テスト用の行描画関数。表示名に続けて、検索の抜粋があれば「|抜粋」を出し、抜粋が渡ったかを文字列で確認できるようにする。
  const renderRow = (
    session: DaemonSessionSummary,
    options?: { searchSnippet?: string | undefined },
  ): ReactNode => (
    <div key={session.sessionId}>
      {session.displayName}
      {options?.searchSnippet ? `|${options.searchSnippet}` : ''}
    </div>
  );

  // 【補足】読み込み済みのカタログに無いセッションでも、内容検索で一致すれば（ghost hit = カタログ外の一致）一覧に合流させ、
  // 抜粋を行へ渡すことを確認する。検索 API には中断用の AbortSignal が渡される（入力が変わったら古い検索を中断するため）。
  it('merges content hits not in the loaded catalog and forwards the snippet', async () => {
    const client = makeSearchClient({
      sessions: [{ sessionId: 'loaded', displayName: 'Loaded session' }],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'ghost-hit',
              workspaceCwd: '/tmp/project',
              displayName: 'Ghost hit',
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    expect(client.searchWorkspaceSessions).toHaveBeenCalledWith(
      '/tmp/project',
      'qdrant',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // The content hit renders with its snippet even though the loaded
    // catalog page doesn't carry the session; the non-matching loaded
    // session is filtered out.
    //
    // 日本語
    // 読み込み済みのカタログページにそのセッションが無くても、内容検索の一致は抜粋付きで描画される。
    // 一方、検索に一致しない読み込み済みセッションは除外される。
    expect(container.textContent).toContain('Ghost hit');
    expect(container.textContent).toContain('qdrant excerpt');
    expect(container.textContent ?? '').not.toContain('Loaded session');
  });

  // 【補足】ローカルの一覧に既にあるセッションが検索に一致した場合は、検索結果側の（古いかもしれない）名前ではなく
  // カタログの最新の情報を使い、抜粋だけを付け加えることを確認する。
  it('keeps the catalog entry for a content hit already listed locally', async () => {
    const client = makeSearchClient({
      sessions: [{ sessionId: 'loaded-hit', displayName: 'Loaded hit' }],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'loaded-hit',
              workspaceCwd: '/tmp/project',
              displayName: 'Stale search name',
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    expect(container.textContent).toContain('Loaded hit');
    expect(container.textContent).toContain('qdrant excerpt');
    expect(container.textContent ?? '').not.toContain('Stale search name');
  });

  // 【補足】ピン留めされた ghost hit は、excludePinned でも除外せずに描画することを確認する。
  it('renders a pinned ghost hit instead of dropping it with excludePinned', async () => {
    const client = makeSearchClient({
      sessions: [],
      searchResults: {
        results: [
          {
            session: {
              sessionId: 'pinned-ghost',
              workspaceCwd: '/tmp/project',
              displayName: 'Pinned ghost',
              isPinned: true,
            },
            snippet: 'qdrant excerpt',
          },
        ],
      },
    });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      excludePinned: true,
      renderSession: renderRow,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();

    // The pinned page never carries this ghost, so excluding it like a
    // loaded pinned row would render the matching session nowhere (R2-2).
    //
    // 日本語
    // ピン留め欄のページにはこの ghost hit が含まれないので、読み込み済みのピン留め行と同じように除外すると、
    // 一致したセッションがどこにも表示されなくなってしまう（R2-2）。
    // 【補足】R2-2 はレビュー指摘の番号と思われる【推測】。
    expect(container.textContent).toContain('Pinned ghost');
    expect(container.textContent).toContain('qdrant excerpt');
  });

  // 【補足】検索語が有効なまま、一致したセッションが削除された（reloadToken が増えた）場合、その行が消えることを確認する。
  it('drops a hit row after its session is deleted while the query stays active', async () => {
    const listPage = vi.fn().mockResolvedValue({ sessions: [] });
    const search = vi.fn().mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 'ghost',
            workspaceCwd: '/tmp/project',
            displayName: 'Ghost hit',
          },
          snippet: 'qdrant excerpt',
        },
      ],
    });
    const client = {
      searchWorkspaceSessions: search,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: listPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
      reloadToken: 0,
    });
    await flush();
    await advanceSearchDebounce();
    await flush();
    expect(container.textContent).toContain('Ghost hit');

    // The session is deleted: catalog and transcript are gone and the
    // reload token bumps — the settled hit must not resurrect it.
    //
    // 日本語
    // セッションが削除された: カタログからも会話記録からも消え、再読み込みトークンが増える。確定済みの一致結果でそれを復活させてはならない。
    search.mockResolvedValue({ results: [] });
    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
      reloadToken: 1,
    });
    await advanceSearchDebounce();
    await flush();

    expect(container.textContent ?? '').not.toContain('Ghost hit');
  });

  // 【補足】削除の通知が無くても、10 秒間隔のカタログのポーリングでセッションが消えたことを検知したら、
  // 検索をやり直して一致行を消すことを確認する。偽タイマーで時間を細かく進めている。
  it('drops a hit row when a poll-observed catalog change removes the session', async () => {
    vi.useFakeTimers();
    const tick = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    const listPage = vi.fn().mockResolvedValue({
      sessions: [{ sessionId: 's1', displayName: 'Loaded hit' }],
    });
    const search = vi.fn().mockResolvedValue({
      results: [
        {
          session: {
            sessionId: 's1',
            workspaceCwd: '/tmp/project',
            displayName: 'Loaded hit',
          },
          snippet: 'qdrant excerpt',
        },
      ],
    });
    const client = {
      searchWorkspaceSessions: search,
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: listPage,
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;

    renderSection({
      client,
      expanded: true,
      searchQuery: 'qdrant',
      renderSession: renderRow,
    });
    await tick(1); // catalog fetch settles （カタログ取得が完了）
    await tick(350); // content-search debounce fires （内容検索のデバウンスが発火）
    await tick(1); // search response settles （検索の応答が完了）
    expect(container.textContent).toContain('Loaded hit');
    expect(container.textContent).toContain('qdrant excerpt');

    // Another client deletes the session: the next 10s poll drops it from
    // the catalog — no handler token bump, only the membership change.
    //
    // 日本語
    // 別のクライアントがセッションを削除する: 次の 10 秒ごとのポーリングでカタログから消える。
    // ハンドラーによるトークンの増加は無く、変化するのは一覧の構成だけ。
    listPage.mockResolvedValue({ sessions: [] });
    search.mockResolvedValue({ results: [] });
    await tick(10_000); // catalog poll （カタログのポーリング）
    await tick(350); // content-search refetch debounce （内容検索の再取得デバウンス）
    await tick(1);

    expect(search).toHaveBeenCalledTimes(2);
    expect(container.textContent ?? '').not.toContain('Loaded hit');
  });
});

// 【補足】ワークスペース概要の取得の配線（いつ取得し、いつ止めるか）を検証する。
describe('WorkspaceSection overview plumbing', () => {
  // 【補足】手順:
  // 1. カードが閉じている間は、フォーカスや 60 秒経過があっても取得しない
  // 2. ホバーから 299ms では取得せず、300ms で開いた時点で 1 回取得する
  // 3. 開いている間は 30 秒ごとに再取得する
  // 4. 閉じて折りたたんだ後は、フォーカスや時間経過があっても取得しない
  // 5. キーボードフォーカス（focusin）で開くと再び取得する
  it('loads details after hover or focus and stops refreshing when closed', async () => {
    vi.useFakeTimers();
    const client = makeOverviewClient();
    renderSection({ client, expanded: true, overviewEnabled: true });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    const header = container.querySelector<HTMLElement>(
      '[class*="headerRow"]',
    )!;
    await act(async () => {
      header.dispatchEvent(new Event('pointerover', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(client.workspaceMcp).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
    await act(async () => {
      header.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    renderSection({
      client,
      expanded: false,
      overviewEnabled: true,
      reloadToken: 1,
    });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
    await act(async () => {
      header.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(client.workspaceMcp).toHaveBeenCalledTimes(3);
  });

  // 【補足】独自ヘッダーでも、そのメニューが開いた（overviewMenuOpen）ときは取得し、結果を headerActions に渡すことを確認する。
  it('fetches for a custom header when its menu opens', async () => {
    const client = makeOverviewClient();
    const headerActions = vi.fn(() => null);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      renderHeader: () => <span>custom header</span>,
      headerActions,
      overviewMenuOpen: true,
    });
    await flush();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
    // The path and chips stay hidden under a custom header.
    // （独自ヘッダーの下では、パスとチップは非表示のまま。）
    expect(
      document.querySelector('[data-web-shell-workspace-overview]'),
    ).toBeNull();
  });

  // 【補足】折りたたんだ後も、最後に取得したスナップショットを headerActions に渡し続け、再取得はしないことを確認する。
  it('keeps the last snapshot for the header actions while collapsed', async () => {
    const client = makeOverviewClient();
    const headerActions = vi.fn(() => null);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      headerActions,
    });
    const dialog = await openDetailsDialog(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      headerActions.mock.calls.some(([, context]) => Boolean(context.overview)),
    ).toBe(true);
    // Close the hover details so only the retained snapshot — not the live
    // hook state — can feed the collapsed header actions.
    //
    // 日本語
    // ホバーカードを閉じ、折りたたまれたヘッダー操作に供給できるのが（ライブのフックの状態ではなく）保持済みのスナップショットだけになるようにする。
    await act(async () => {
      dialog.dispatchEvent(new Event('pointerout', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
    });
    vi.useRealTimers();
    headerActions.mockClear();
    renderSection({
      client,
      expanded: false,
      overviewEnabled: true,
      headerActions,
    });
    await flush();
    const lastCall = headerActions.mock.calls.at(-1);
    expect(lastCall?.[1].overview).toBeDefined();
    // Collapsing with closed consumers does not restart the overview.
    // （利用者がすべて閉じた状態で折りたたんでも、概要の取得は再開しない。）
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
  });

  // 【補足】再読み込みトークン（reloadToken）が変わると、表示中のファセットを再取得することを確認する。
  it('refetches the visible facets when the reload token changes', async () => {
    const client = makeOverviewClient();
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      reloadToken: 0,
    });
    await openDetailsDialog();
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(1);
    renderSection({
      client,
      expanded: true,
      overviewEnabled: true,
      reloadToken: 1,
    });
    await flush();
    expect(client.workspaceMcp).toHaveBeenCalledTimes(2);
  });

  // 【補足】デーモンが走査件数の上限に達した（truncated: true）場合、合計は下限値として「3+」と表示することを確認する。
  it('marks the total as a lower bound when the daemon capped its scan', async () => {
    const workspaceMcp = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/tmp/other',
      initialized: true,
      servers: [],
    });
    const client = {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        workspaceMcp,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
          sessions: [
            { sessionId: 'a', workspaceCwd: '/tmp/other' },
            { sessionId: 'b', workspaceCwd: '/tmp/other' },
            { sessionId: 'c', workspaceCwd: '/tmp/other' },
          ],
          // No next page, but the scan hit the daemon's cap.
          // （次のページは無いが、走査がデーモンの上限に達した。）
          truncated: true,
        }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
    renderSection({
      client,
      workspace: { ...trustedWorkspace, id: 'other', cwd: '/tmp/other' },
      expanded: true,
      overviewEnabled: true,
    });
    await flush();
    await openDetailsDialog();
    expect(sessionCount('Total')).toBe('3+');
  });
});

// 【補足】セッションの親子ツリー表示を検証する。派生セッション（parentSessionId を持つ子セッション。
// 例: 既存セッションから分岐して作ったセッション）は、親の下に折りたたまれて表示される。
describe('WorkspaceSection session tree', () => {
  // 【補足】指定したセッション一覧を返すモッククライアント。
  function treeClient(sessions: DaemonSessionSummary[]): DaemonClient {
    return {
      workspaceByCwd: vi.fn(() => ({
        workspaceGit,
        listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions }),
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
      })),
    } as unknown as DaemonClient;
  }

  // 【補足】テスト用の行描画関数。ツリー情報（深さ・子の数・展開状態）を data 属性に出し、
  // 子を持つ行には展開トグルボタンを付けて、tree.onToggle が呼ばれるようにする。
  function treeRow(
    session: DaemonSessionSummary,
    options?: {
      searchSnippet?: string | undefined;
      tree?: SessionTreeRenderOptions;
    },
  ): ReactNode {
    const tree = options?.tree;
    return (
      <div
        key={session.sessionId}
        data-session-id={session.sessionId}
        data-tree-depth={tree?.depth}
        data-tree-children={tree?.childCount}
      >
        {session.displayName}
        {tree && tree.childCount > 0 ? (
          <button
            type="button"
            aria-label={`toggle ${session.sessionId}`}
            aria-expanded={tree.expanded}
            onClick={tree.onToggle}
          >
            toggle
          </button>
        ) : null}
      </div>
    );
  }

  // 【補足】親セッションと、その派生（子）セッションのテスト用データ。
  const parent: DaemonSessionSummary = {
    sessionId: 'parent',
    displayName: 'Parent session',
    sourceType: 'default',
    updatedAt: '2026-01-02T00:00:00.000Z',
  } as DaemonSessionSummary;
  const child: DaemonSessionSummary = {
    sessionId: 'child',
    displayName: 'Derived session',
    parentSessionId: 'parent',
    sourceType: 'default',
    updatedAt: '2026-01-03T00:00:00.000Z',
  } as DaemonSessionSummary;

  // 【補足】子セッションは、折りたたまれた親の下に隠れて表示されず、親には子の数（1）と展開トグルが付くことを確認する。
  it('renders a derived session under its collapsed parent', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Parent session');
    expect(container.textContent).not.toContain('Derived session');
    const toggle = container.querySelector<HTMLElement>(
      '[aria-label="toggle parent"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(
      container
        .querySelector('[data-session-id="parent"]')
        ?.getAttribute('data-tree-children'),
    ).toBe('1');
  });

  // 【補足】親を展開すると子が深さ 1 で表示され、展開状態がワークスペースごとのキーで localStorage に保存されることを確認する。
  it('reveals the derived session after expanding and remembers it', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLElement>('[aria-label="toggle parent"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.textContent).toContain('Derived session');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
    expect(
      window.localStorage.getItem(
        'qwen.web-shell.sidebar.session-tree-expanded:primary',
      ),
    ).toContain('parent');
  });

  // 【補足】検索で子だけが一致した場合、親の下に隠さず深さ 0 の平坦な行として表示することを確認する。
  it('keeps a matched derived session visible when only it matches', async () => {
    renderSection({
      client: treeClient([parent, child]),
      expanded: true,
      sourceType: 'default',
      searchQuery: 'Derived',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Derived session');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('0');
  });

  // 【補足】親も検索に一致する場合は、親を展開して子を深さ 1 で表示することを確認する。
  it('expands a parent that also matches the search', async () => {
    const matchingParent = { ...parent, displayName: 'Derived parent' };
    const matchingChild = { ...child, displayName: 'Derived child' };
    renderSection({
      client: treeClient([matchingParent, matchingChild]),
      expanded: true,
      sourceType: 'default',
      searchQuery: 'Derived',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).toContain('Derived child');
    expect(
      container
        .querySelector('[data-session-id="child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('1');
  });

  // 【補足】親がピン留めで通常一覧から除かれている場合でも、子セッションは深さ 0 の行として表示されることを確認する。
  it('keeps a derived session of a pinned-away parent visible', async () => {
    const pinnedParent = {
      ...parent,
      sessionId: 'pinned-parent',
      displayName: 'Pinned parent',
      isPinned: true,
    } as DaemonSessionSummary;
    const pinnedChild = {
      ...child,
      sessionId: 'pinned-child',
      displayName: 'Pinned parent child',
      parentSessionId: 'pinned-parent',
    } as DaemonSessionSummary;
    renderSection({
      client: treeClient([pinnedParent, pinnedChild]),
      expanded: true,
      sourceType: 'default',
      excludePinned: true,
      renderSession: treeRow,
    });
    await flush();

    // The project list lifts the pinned parent out, so the child keeps a flat
    // row instead of being stranded behind a row this list does not render.
    //
    // 日本語
    // プロジェクトの一覧はピン留めの親を外へ出すので、子は、この一覧が描画しない行の陰に取り残されるのではなく、平坦な行のまま残る。
    expect(container.textContent).toContain('Pinned parent child');
    expect(
      container
        .querySelector('[data-session-id="pinned-child"]')
        ?.getAttribute('data-tree-depth'),
    ).toBe('0');
  });

  // 【補足】折りたたまれた親（子を含む）はプレビュー件数で 1 行と数えるので、親 1 + 他 4 = 5 行で「さらに表示」は出ないことを確認する。
  it('counts a collapsed parent as one preview row', async () => {
    const others = Array.from({ length: 4 }, (_, index) => ({
      sessionId: `other-${index}`,
      displayName: `Other ${index}`,
      sourceType: 'default',
      updatedAt: `2026-01-0${index + 4}T00:00:00.000Z`,
    })) as DaemonSessionSummary[];
    renderSection({
      client: treeClient([parent, child, ...others]),
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();

    expect(container.textContent).not.toContain('Derived session');
    expect(container.textContent).not.toMatch(/Show \d+ more/);
  });

  // 【補足】ツリー表示の行に対して名前変更を開始しても、展開済みの表示件数（15 行）が維持されることを確認する。
  // 件数の上限を「生のセッション配列の添字」ではなく「描画される行」で数えていることの検証。
  it('keeps the expanded bound when renaming a visible tree row', async () => {
    // A collapsed parent carrying 100 children sits ahead of 100 roots: 201
    // raw sessions render as 101 rows. The 15th rendered row (s-13) has raw
    // index 114, so a raw-array bound would mount the whole tree on rename.
    //
    // 日本語
    // 100 個の子を持つ折りたたまれた親が、100 個のルートセッションの前にある: 生のセッション 201 件は 101 行として描画される。
    // 描画上 15 番目の行（s-13）は生の配列の添字では 114 になるので、上限を生の配列基準で数えると、
    // 名前変更のときにツリー全体がマウントされてしまう。
    const collapsedParent = {
      sessionId: 'p',
      displayName: 'Collapsed parent',
      sourceType: 'default',
      updatedAt: '2026-02-01T00:00:00.000Z',
    } as DaemonSessionSummary;
    const children = Array.from({ length: 100 }, (_, index) => ({
      sessionId: `c-${index}`,
      displayName: `Child ${index}`,
      parentSessionId: 'p',
      sourceType: 'default',
      updatedAt: '2026-01-15T00:00:00.000Z',
    })) as DaemonSessionSummary[];
    const roots = Array.from({ length: 100 }, (_, index) => ({
      sessionId: `s-${index}`,
      displayName: `Root ${index}`,
      sourceType: 'default',
      updatedAt: '2026-01-10T00:00:00.000Z',
    })) as DaemonSessionSummary[];
    const client = treeClient([collapsedParent, ...children, ...roots]);
    const rows = () => container.querySelectorAll('[data-session-id]');
    const expandButton = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        /^Show \d+ more$/.test(button.textContent ?? ''),
      );

    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
    });
    await flush();
    expect(rows()).toHaveLength(5);
    act(() => expandButton()?.click());
    expect(rows()).toHaveLength(15);
    expect(container.querySelector('[data-session-id="s-13"]')).not.toBeNull();

    // Open a rename on the visible 15th row; the bound must hold in row space.
    // （見えている 15 番目の行で名前変更を開く。上限は行の単位で保たれなければならない。）
    renderSection({
      client,
      expanded: true,
      sourceType: 'default',
      renderSession: treeRow,
      editingSessionId: 's-13',
    });
    await flush();
    expect(rows()).toHaveLength(15);
    expect(container.querySelector('[data-session-id="s-13"]')).not.toBeNull();
    expect(expandButton()).toBeDefined();
  });
});
