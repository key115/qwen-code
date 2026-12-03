import { vi, type Mock } from 'vitest';
import * as React from 'react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

export { flushReact as flushSidebar } from './reactHarness';

// 【補足】このファイルの役割: サイドバー（WebShellSidebar）のテスト群
// （client/components/sidebar/WebShellSidebar.*.test.tsx など多数）が共通で使う、
// デーモン（daemon: バックエンドの qwen サーバー）関連フックのモック一式と DOM シム、テストデータ生成関数を提供する。
// 各テストファイルは createSidebarMocks() で「モックの束」を 1 つ作り、vi.mock のファクトリから
// それを参照して useConnection / useSessions などのフックの戻り値を差し替える。
// 【補足】`vi.fn()` は呼び出し記録付きのモック関数（Java の Mockito の mock に近い）。
// `mockResolvedValue(x)` は「呼ばれたら Promise.resolve(x) を返す」設定。

// 【補足】セッション一覧の 1 ページ分の状態。`data` は本物のカタログフックの「読み込み済みデータ」を表す。
interface SessionPageState {
  sessions: DaemonSessionSummary[];
  data?: DaemonSessionSummary[];
}

// 【補足】useWebShellSessions フックのモック戻り値を組み立てる。enabled が false なら空一覧を返し、
// true なら state をそのまま通しつつ catalogQuery を添える。
// ジェネリクス `<State extends SessionPageState, ...>` は Java の `<S extends SessionPageState>` と同じ上限境界付き型引数。
// 戻り値型の `State & {...}` は交差型（intersection type）で、「State のプロパティ + 追加プロパティ」を表す。
export function resolveWebShellSessions<
  State extends SessionPageState,
  Query extends Record<string, unknown>,
>(
  state: State,
  enabled: boolean,
  catalogQuery: Query,
): State & {
  sessions: DaemonSessionSummary[];
  data: DaemonSessionSummary[] | undefined;
  catalogQuery: Query;
} {
  if (!enabled) {
    return { ...state, sessions: [], data: undefined, catalogQuery };
  }

  // An absent key is a legacy settled fixture; an explicit undefined value
  // models the real catalog hook before its first page has loaded.
  //
  // 日本語
  // `data` キー自体が無いのは、旧来の「読み込み完了済み」フィクスチャ。`data: undefined` が明示されている場合は、
  // 本物のカタログフックが最初のページを読み込む前の状態を表す。
  // 【補足】Object.hasOwn でキーの有無を区別している（`state.data === undefined` だけでは両者を区別できない）。
  // 読み込み前なら sessions は空配列として返す。
  const data = Object.hasOwn(state, 'data') ? state.data : state.sessions;
  return {
    ...state,
    sessions: data === undefined ? [] : state.sessions,
    data,
    catalogQuery,
  };
}

export function installSidebarDomShims(): void {
  // IS_REACT_ACT_ENVIRONMENT and Element.prototype.scrollIntoView are owned
  // by test/setup.ts, a vitest setupFile that runs before any test module
  // body — re-installing them here would be unreachable no-ops. This file
  // only adds the pointer-event API jsdom lacks, which the sidebar suites
  // dispatch directly.
  //
  // 日本語
  // IS_REACT_ACT_ENVIRONMENT と Element.prototype.scrollIntoView は test/setup.ts が担当する。setup.ts は
  // vitest の setupFile で、どのテストモジュール本体よりも先に実行されるため、ここで再設定しても
  // 到達しない無意味な処理になる。このファイルが追加するのは、jsdom に欠けていてサイドバーのテスト群が
  // 直接ディスパッチするポインターイベント（PointerEvent）関連の API だけである。
  // 【補足】PointerEvent が無ければ MouseEvent で代用し、ポインターキャプチャ系メソッドは何もしないスタブにする。
  // Radix UI のメニュー等がこれらを呼ぶため、無いと例外になる。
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
}

// 【補足】テスト用のセッション概要（DaemonSessionSummary）を既定値付きで作る。overrides で一部だけ上書きできる。
// `Partial<T>` は「T の全プロパティを省略可能にした型」。
export function makeSidebarSession(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/tmp/project',
    displayName: `Session ${sessionId}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived: false,
    isPinned: false,
    groupId: null,
    color: null,
    ...overrides,
  } as DaemonSessionSummary;
}

// 【補足】要素をクリックする。Radix のメニュートリガーなど pointerdown/pointerup に反応する部品向けに、
// includePointerEvents が true なら click の前にポインターイベントも発火させる。
export function clickSidebarElement(
  element: HTMLElement,
  includePointerEvents = false,
): void {
  if (includePointerEvents) {
    element.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  }
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

// ---------------------------------------------------------------------------
// Shared mocked-daemon skeleton for the WebShellSidebar suites.
//
// `createSidebarMocks` is called once at the test file's top level; the
// bundle is a single set of module-level objects, stable across renders.
// Test files must reference the bundle from their vi.mock factories only
// through deferred arrows (render-time reads), never at factory-execution
// time, so the factories stay safe no matter which import resolves the
// mocked module first. A fresh per-render object from a mocked hook is the
// known trigger for the Radix popper measurement loop in jsdom.
//
// 日本語
// WebShellSidebar のテスト群で共有する、デーモンをモックするための骨組み。
//
// `createSidebarMocks` はテストファイルのトップレベルで 1 回だけ呼ぶ。返される束はモジュールレベルの
// オブジェクト 1 組で、再描画をまたいでも同一（参照が安定）である。テストファイルの vi.mock ファクトリから
// この束を参照するときは、必ず遅延評価のアロー関数経由（描画時に読む）にし、ファクトリ実行時に直接
// 読んではならない。そうすれば、どの import が先にモック対象モジュールを解決しても安全である。
// モックしたフックが描画のたびに新しいオブジェクトを返すと、jsdom 上で Radix の popper（ポップアップ位置計算）が
// 計測ループに陥ることが知られている。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られて import より前に実行されるため、ファクトリ実行時点では
// createSidebarMocks() の結果がまだ未初期化のことがある。「() => mocks.connection」のように関数で包むのはそのため。
// ---------------------------------------------------------------------------

/** Approval modes the mocked daemon-react-sdk module exposes. （モックした daemon-react-sdk モジュールが公開する承認モード一覧） */
export const DAEMON_APPROVAL_MODES: string[] = [
  'default',
  'plan',
  'auto-edit',
  'auto',
  'yolo',
];

export interface SidebarConnectionCapabilities {
  qwenCodeVersion: string;
  features: string[];
  workspaceCwd?: string;
  workspaces?: DaemonWorkspaceCapability[];
}

// 【補足】useConnection() フックが返す接続状態のモック。sessionContext はユニオン型（union type）で、
// kind の値によってどの形かを判別する（TypeScript の「判別可能なユニオン」。Java の sealed interface に近い）。
export interface SidebarConnection {
  status: 'connected';
  sessionId: string | null;
  workspaceCwd: string;
  /** Partial: suites flip single feature bits on the connection at runtime. （Partial にしているのは、テストが実行中に接続の機能フラグを 1 つずつ切り替えるため） */
  capabilities?: Partial<SidebarConnectionCapabilities>;
  /** Suites flip transcript-load state at runtime (restore-failure flows). （テストが実行中にトランスクリプト読み込み状態を切り替える（復元失敗のフロー）） */
  error?: Error | undefined;
  loadingTranscript: boolean;
  sessionContext?:
    | { kind: 'workspace'; cwd: string }
    | { kind: 'standalone' }
    | { kind: 'live' };
  supportedCommands?: { workflowsEnabled?: boolean };
}

export function createSidebarConnection(
  overrides: Partial<SidebarConnection> = {},
): SidebarConnection {
  return {
    status: 'connected',
    sessionId: null,
    workspaceCwd: '/tmp/project',
    loadingTranscript: false,
    ...overrides,
  };
}

export interface SidebarWorkspaceClient {
  workspaceByCwd: Mock;
  searchWorkspaceSessions?: Mock;
  /** Paginated workspace catalog read (standalone-sessions flows). （ワークスペースのセッションカタログをページ単位で読む（standalone セッション系のフロー用）） */
  listWorkspaceSessionsPage: Mock;
  /** Paginated standalone catalog read. （standalone（ワークスペースに属さない）セッションのカタログをページ単位で読む） */
  listStandaloneSessionsPage: Mock;
  archiveStandaloneSessions: Mock;
  updateSessionMetadata: Mock;
}

export interface SidebarWorkspace {
  baseUrl?: string;
  /** Partial: suites flip single feature bits on the workspace at runtime. （Partial にしているのは、テストが実行中にワークスペースの機能フラグを 1 つずつ切り替えるため） */
  capabilities?: Partial<SidebarConnectionCapabilities>;
  client: SidebarWorkspaceClient;
  refreshCapabilities: Mock;
}

// 【補足】useWorkspace() 相当のモックを作る。client の各メソッドは空結果で解決する vi.fn()。
// searchWorkspaceSessions は「検索機能をサポートするデーモン」を再現したいときだけ生やす
// （条件付きスプレッド `...(cond ? {...} : {})` でプロパティ自体の有無を切り替えている）。
export function createSidebarWorkspace(
  options: {
    baseUrl?: string;
    colorOptions?: string[];
    searchWorkspaceSessions?: boolean;
    capabilities?: Partial<SidebarConnectionCapabilities>;
  } = {},
): SidebarWorkspace {
  const client: SidebarWorkspaceClient = {
    ...(options.searchWorkspaceSessions
      ? {
          searchWorkspaceSessions: vi.fn().mockResolvedValue({ results: [] }),
        }
      : {}),
    listWorkspaceSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    listStandaloneSessionsPage: vi.fn().mockResolvedValue({ sessions: [] }),
    archiveStandaloneSessions: vi.fn(),
    updateSessionMetadata: vi.fn().mockResolvedValue({ prs: [] }),
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessions: vi.fn().mockResolvedValue([]),
      listSessionGroups: vi.fn().mockResolvedValue({
        groups: [],
        colorOptions: options.colorOptions ?? [],
      }),
      updateSessionMetadata: vi.fn().mockResolvedValue({ prs: [] }),
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/project',
        available: true,
        pullRequests: [],
      }),
    })),
  };
  return {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    capabilities: options.capabilities,
    client,
    refreshCapabilities: vi.fn(),
  };
}

export interface SidebarWorkspaceActions {
  addWorkspace: Mock;
  removeWorkspace: Mock;
  listSessionGroups: Mock;
  createSessionGroup: Mock;
  updateSessionGroup: Mock;
  deleteSessionGroup: Mock;
  updateSessionOrganization: Mock;
}

export function createSidebarWorkspaceActions(
  options: {
    colorOptions?: string[];
  } = {},
): SidebarWorkspaceActions {
  return {
    addWorkspace: vi.fn(),
    removeWorkspace: vi.fn(),
    listSessionGroups: vi.fn().mockResolvedValue({
      groups: [],
      colorOptions: options.colorOptions ?? [],
    }),
    createSessionGroup: vi.fn(),
    updateSessionGroup: vi.fn(),
    deleteSessionGroup: vi.fn(),
    updateSessionOrganization: vi.fn(),
  };
}

export interface SidebarSessionPageState {
  sessions: DaemonSessionSummary[];
  loading: boolean;
  error: Error | null;
  data?: DaemonSessionSummary[];
  reload: Mock;
  deleteSession: Mock;
  archiveSession: Mock;
  unarchiveSession: Mock;
  exportSession: Mock;
}

/**
 * One catalog page (active/pinned/archived). `includeData: false` keeps the
 * legacy settled shape without the explicit `data` key.
 *
 * 日本語
 * カタログの 1 ページ分（アクティブ/ピン留め/アーカイブ）の状態を作る。`includeData: false` にすると、
 * 明示的な `data` キーを持たない旧来の「読み込み完了済み」の形のままにする。
 * 【補足】sessions と data は同じ配列を共有するので、テストが sessions に push すると data にも反映される。
 */
export function createSidebarSessionPageState(
  options: {
    includeData?: boolean;
  } = {},
): SidebarSessionPageState {
  const sessions: DaemonSessionSummary[] = [];
  const state: SidebarSessionPageState = {
    sessions,
    loading: false,
    error: null,
    reload: vi.fn().mockResolvedValue(undefined),
    deleteSession: vi.fn().mockResolvedValue(true),
    archiveSession: vi.fn().mockResolvedValue(true),
    unarchiveSession: vi.fn().mockResolvedValue(true),
    exportSession: vi.fn(),
  };
  if (options.includeData !== false) {
    state.data = sessions;
  }
  return state;
}

export interface SidebarMocksOptions {
  /** `connection.capabilities`; the brand suites carry the daemon version. （`connection.capabilities` に入る値。ブランド表示のテストはここにデーモンのバージョンを入れる） */
  connectionCapabilities?: SidebarConnectionCapabilities;
  workspaceCapabilities?: SidebarConnectionCapabilities;
  workspaceBaseUrl?: string;
  colorOptions?: string[];
  searchWorkspaceSessions?: boolean;
  /** The workspace-removal pages keep the legacy no-`data` shape. （ワークスペース削除のテストでは、ページを `data` キー無しの旧来の形のままにする） */
  includePageData?: boolean;
  connection?: Partial<SidebarConnection>;
}

export interface SidebarMocks {
  connection: SidebarConnection;
  workspace: SidebarWorkspace;
  workspaceActions: SidebarWorkspaceActions;
  /** Stable `useActions()` payload. （`useActions()` が返す、参照が安定したオブジェクト） */
  actions: { renameSession: Mock; bindSessionPr: Mock };
  /** Stable `useChannels()` payload. （`useChannels()` が返す、参照が安定したオブジェクト） */
  channels: {
    data: undefined;
    catalog: never[];
    channels: Record<string, never>;
  };
  active: SidebarSessionPageState;
  pinned: SidebarSessionPageState;
  archived: SidebarSessionPageState;
  refreshSessionCatalogQueries: Mock;
  useSessionCatalogQueries: Mock;
  loadSession: Mock;
}

/**
 * The stable per-file bundle of the sidebar suites' mocked daemon state.
 *
 * 日本語
 * サイドバーのテスト群が使う、モックしたデーモン状態の束（テストファイルごとに 1 つ、参照が安定）を作る。
 * 【補足】active / pinned / archived はセッション一覧の 3 種類のページ。どれを返すかは sidebarSessionPage() が決める。
 */
export function createSidebarMocks(
  options: SidebarMocksOptions = {},
): SidebarMocks {
  const pageOptions = { includeData: options.includePageData };
  return {
    connection: createSidebarConnection({
      capabilities: options.connectionCapabilities,
      ...options.connection,
    }),
    workspace: createSidebarWorkspace({
      baseUrl: options.workspaceBaseUrl,
      colorOptions: options.colorOptions,
      searchWorkspaceSessions: options.searchWorkspaceSessions,
      capabilities: options.workspaceCapabilities,
    }),
    workspaceActions: createSidebarWorkspaceActions({
      colorOptions: options.colorOptions,
    }),
    actions: {
      renameSession: vi.fn(),
      bindSessionPr: vi.fn().mockResolvedValue({ prs: [] }),
    },
    channels: { data: undefined, catalog: [], channels: {} },
    active: createSidebarSessionPageState(pageOptions),
    pinned: createSidebarSessionPageState(pageOptions),
    archived: createSidebarSessionPageState(pageOptions),
    refreshSessionCatalogQueries: vi.fn(),
    useSessionCatalogQueries: vi.fn(() => []),
    loadSession: vi.fn(),
  };
}

/** The page selected by the mocked useSessions options. （モックした useSessions に渡されたオプションに応じて選ばれるページ） */
// 【補足】archiveState === 'archived' ならアーカイブ、group === 'pinned' ならピン留め、それ以外はアクティブを返す。
export function sidebarSessionPage(
  mocks: SidebarMocks,
  options?: { archiveState?: string; group?: string },
): SidebarSessionPageState {
  if (options?.archiveState === 'archived') {
    return mocks.archived;
  }
  if (options?.group === 'pinned') {
    return mocks.pinned;
  }
  return mocks.active;
}

/**
 * useWebShellSessions in the settled-catalog shape: the page state passes
 * through with a legacy catalog query attached. The query is memoized the
 * way the real hook keys it (enabled excluded) so its identity survives
 * re-renders and catalog-refresh effects do not re-fire on it.
 *
 * 日本語
 * 「カタログ読み込み済み」の形をとる useWebShellSessions のモック。ページ状態をそのまま通し、旧来形式の
 * カタログクエリを添える。クエリは本物のフックと同じキー（enabled は除外）で useMemo しているので、
 * 再描画をまたいでも同一性が保たれ、カタログ再読み込みの effect がそれを理由に再発火しない。
 * 【補足】オプションを JSON 文字列化して依存配列のキーにしているのは、呼び出し側が毎回新しいオブジェクトを
 * 渡しても内容が同じならメモ化を維持するため。`enabled: _enabled` は分割代入で enabled を取り除く書き方。
 */
export function useResolvedWebShellSessions(
  mocks: SidebarMocks,
  options?: { enabled?: boolean; archiveState?: string; group?: string },
) {
  const state = sidebarSessionPage(mocks, options);
  const workspaceCwd = mocks.connection.workspaceCwd;
  const { enabled: _enabled, ...catalogOptions } = options ?? {};
  const optionsKey = JSON.stringify(catalogOptions);
  const catalogQuery = React.useMemo(
    () => ({
      routeKind: 'legacy' as const,
      workspaceCwd,
      options: JSON.parse(optionsKey),
    }),
    [optionsKey, workspaceCwd],
  );
  return resolveWebShellSessions(
    state,
    options?.enabled !== false,
    catalogQuery,
  );
}

/**
 * Stateful useSessionCatalogQuery mock: mirrors the page read from
 * `client.workspaceByCwd(cwd).listWorkspaceSessions` and auto-loads once.
 *
 * 日本語
 * 状態を持つ useSessionCatalogQuery のモック。`client.workspaceByCwd(cwd).listWorkspaceSessions` から読んだ
 * ページをそのまま反映し、一度だけ自動読み込みする。
 * 【補足】enabled が false または autoLoad が無効なら読み込まない。reload() はテストからも手動で呼べ、
 * 失敗時は error に格納する（`void` は「Promise を意図的に待たない」ことを明示する書き方）。
 */
export function useSidebarSessionCatalogQuery(
  client: SidebarWorkspaceClient,
  query: { workspaceCwd: string; options?: Record<string, unknown> },
  options: { autoLoad?: boolean; enabled?: boolean },
) {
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
    if (options.enabled === false || !options.autoLoad) {
      return;
    }
    void reload().catch((error: Error) => {
      setSnapshot((current) => ({ ...current, loading: false, error }));
    });
  }, [options.autoLoad, options.enabled, reload]);
  return { ...snapshot, reload };
}

/** Settled static page for suites whose render trees never reload it. （描画ツリーが一度も再読み込みしないテスト向けの、読み込み済みの固定ページ） */
export function staticSidebarSessionCatalogQuery() {
  return {
    sessions: [] as DaemonSessionSummary[],
    loading: false,
    error: undefined as Error | undefined,
    reload: vi.fn(),
  };
}
