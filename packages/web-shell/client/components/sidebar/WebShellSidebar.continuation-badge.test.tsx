// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: サイドバーのセッション行に出る「続行（Continue）」バッジの表示条件を検証する。
// - バッジは、デーモンが保存しているプロンプト台帳（prompt ledger）から「直近のプロンプトが実行途中で
//   途切れた」と判定されたセッション（DaemonSessionSummary.needsContinuation === true）に付く。
// - ただし実行中・承認待ち・バックグラウンド処理中など「いま動いている／要対応」のセッションには出さない
//   （判定は WebShellSidebar.tsx のセッション行描画内 `const needsContinuation = ...` で行われる）。
// - 英語/簡体字中国語のローカライズ、git ブランチアイコンとの表示の優先順位も確認する。
// - デーモン接続やセッションカタログのフックは ../../test/sidebarHarness.ts の共通モックで置き換える。

// 【補足】テスト全体で共有するモック一式。capabilities を undefined にし、ワークスペース機能などの
// 追加表示が出ない最小構成にしている。下の分割代入（destructuring）は、よく使うモックを
// 個別の変数として取り出すための TypeScript/JavaScript の構文。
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
// 【補足】useSessionCatalogController() が返すコントローラのモック。毎回同じオブジェクトを返すよう
// モジュールレベルで一度だけ作る（描画ごとに新しいオブジェクトだと effect が再実行され続けるため）。
const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

// 【補足】vi.mock() でデーモン接続用 React フック群を差し替える（import より前に巻き上げて実行される）。
// 各フックは描画時に mocks を参照する遅延アロー関数にしている。useStreamingState は常に 'idle'
// （ストリーミング応答中でない）を返し、実行中扱いにならないようにする。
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

// 【補足】セッションカタログ（セッション一覧の取得・キャッシュ）用フックのモック。
// useWebShellSessions は active/pinned/archived のどのページを返すかを options で選ぶ共通実装、
// useSessionCatalogQuery はワークスペースクライアントのモックから一覧を一度だけ自動読み込みする共通実装を使う。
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

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

// 【補足】サイドバーを指定言語（既定は英語）で描画する。onLoadSession 以外のコールバックは
// このテストでは使わないため空関数。
function renderSidebar(language: 'en' | 'zh-CN' = 'en') {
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
      onNewSession={() => false}
      onLoadSession={loadSession}
      onError={() => {}}
    />
  );
  act(() => {
    root.render(<I18nProvider language={language}>{sidebar}</I18nProvider>);
  });
}

// 【補足】data-web-shell-session-continuation 属性を持つ要素（続行バッジ）を探す。無ければ null。
function continuationBadge(): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    '[data-web-shell-session-continuation]',
  );
}

// 【補足】各テスト前に、モックはモジュールレベルで共有されているため、接続状態・セッション一覧・
// モック関数の呼び出し履歴をすべて初期状態に戻す。前のテストの設定が次のテストに漏れるのを防ぐ。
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
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('WebShellSidebar continuation badge', () => {
  // 【補足】needsContinuation=true でアイドル状態のセッションにはバッジが出て、
  // 表示文字 "Continue" とスクリーンリーダー向けの aria-label が設定されることを確認する。
  // flushSidebar() は保留中の Promise と React の更新を流し切るヘルパー。
  it('shows the badge for an idle session with persisted cut-off evidence', async () => {
    active.sessions = [makeSession('interrupted', { needsContinuation: true })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    const badge = continuationBadge();
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('Continue');
    expect(badge!.getAttribute('aria-label')).toBe('Continue execution needed');
  });

  // 【補足】言語を zh-CN にするとバッジ文字・aria-label が中国語に翻訳されることを確認する。
  it('localizes the badge in zh-CN', async () => {
    active.sessions = [makeSession('interrupted', { needsContinuation: true })];
    active.data = active.sessions;
    renderSidebar('zh-CN');
    await flushSidebar();
    const badge = continuationBadge();
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('待继续');
    expect(badge!.getAttribute('aria-label')).toBe('需要继续执行');
  });

  // 【補足】パラメータ化テスト（JUnit の @ParameterizedTest 相当）。needsContinuation=true でも、
  // プロンプト実行中・作業中・バックグラウンドタスク実行中・バックグラウンド通知ターン中・
  // 承認待ち・ユーザーへの質問待ちのいずれかであればバッジを隠すことを確認する。
  // 「途切れた」というのは保存済みのヒントにすぎず、ライブの状態のほうを優先するため。
  // overrides はスプレッド構文（...）で makeSession の既定値に上書きされる。
  it.each([
    ['an active prompt', { hasActivePrompt: true }],
    ['active work', { activeWorkState: 'active' as const }],
    ['running background tasks', { hasRunningBackgroundTasks: true }],
    [
      'a background notification turn',
      {
        backgroundTurn: {
          turnId: 't1',
          taskId: 'task1',
          kind: 'shell' as const,
          startedAt: 1,
        },
      },
    ],
    [
      'a waiting approval',
      { hasActivePrompt: true, isWaitingForPermission: true },
    ],
    [
      'a waiting user question',
      { hasActivePrompt: true, isWaitingForUserQuestion: true },
    ],
  ])('hides the badge while the session has %s', async (_label, overrides) => {
    active.sessions = [
      makeSession('interrupted', { needsContinuation: true, ...overrides }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(continuationBadge()).toBeNull();
  });

  // 【補足】needsContinuation が無い通常のセッションにはバッジが出ないことを確認する。
  it('shows no badge without the persisted flag', async () => {
    active.sessions = [makeSession('clean')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(continuationBadge()).toBeNull();
  });

  // 【補足】ブランチ情報を持つセッションでは通常 git アイコン（aria-label がブランチ名）が出るが、
  // 続行バッジがあるときは同じ位置をバッジに譲り、git アイコンは表示されないことを確認する。
  it('yields the git icon to the badge', async () => {
    active.sessions = [
      makeSession('interrupted', {
        needsContinuation: true,
        branch: { name: 'feature', baseBranch: 'main' },
      }),
    ];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();
    expect(continuationBadge()).not.toBeNull();
    expect(container.querySelector('[aria-label="feature"]')).toBeNull();
  });
});
