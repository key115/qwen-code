// @vitest-environment jsdom

// 【補足】このファイルの役割: session-catalog-hooks.ts（セッション一覧＝カタログを React から使うためのフック群）のテスト。
// セッション一覧は daemon の listWorkspaceSessionsPage でページ単位に取得し、session-catalog-store.ts の
// ストア（クライアントごとに 1 つ、getSessionCatalogStore で取得）がキャッシュ・重複排除・再取得を担う。
// フックはそのストアを購読して描画する。主に検証すること:
// 1. 同じクエリの複数の利用者（StrictMode の二重マウント含む）で 1 回のリクエストを共有する
// 2. 旧来の Web Shell 向け窓口（useWebShellSessions）が削除などの操作とストア再同期を正しく行う
// 3. 「応答生成中か（hasActivePrompt）」の判定で、daemon のライブ状態（live-state）を一覧ページより優先し、
//    上限付きの一覧ページだけでターン完了と誤判定しない（Issue #9487）
// daemon-react-sdk の useWorkspace / useSessions / useActions はモックに置き換えている。
// （1 行目の @vitest-environment jsdom は jsdom 環境で実行する指定）
import { StrictMode, useMemo } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import type { SessionCatalogQuery } from './session-catalog-store';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';
import {
  SESSION_CATALOG_ERROR_RETRY_MS,
  SESSION_CATALOG_TRAILING_REFRESH_MS,
  getSessionCatalogStore,
} from './session-catalog-store';

// deferred(): 外から resolve できる Promise を作るヘルパー。応答のタイミングをテスト側で制御するために使う。
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

// daemon-react-sdk のモックが返す値（vi.hoisted で vi.mock より先に初期化）。
// - workspace: useWorkspace() の戻り値。client（DaemonClient のモック）と、ワークスペース単位の操作 actions
// - useSessions: 旧来のセッション操作フック。テストでは「こちらが呼ばれないこと」を確認する
// - setDaemonActivePrompt: 応答生成中フラグをプロバイダーへ伝える関数
const mocks = vi.hoisted(() => ({
  workspace: {
    client: undefined as unknown,
    workspaceCwd: '/primary',
    actions: {
      deleteSession: vi.fn(),
      deleteSessions: vi.fn(),
      archiveSession: vi.fn(),
      unarchiveSession: vi.fn(),
    },
  },
  useSessions: vi.fn(() => ({
    deleteSession: vi.fn(),
    deleteSessions: vi.fn(),
    archiveSession: vi.fn(),
    unarchiveSession: vi.fn(),
    exportSession: vi.fn(),
    loadSession: vi.fn(),
    resumeSession: vi.fn(),
    newSession: vi.fn(),
    releaseSession: vi.fn(),
  })),
  setDaemonActivePrompt: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({
    setDaemonActivePrompt: mocks.setDaemonActivePrompt,
  }),
  useSessions: mocks.useSessions,
  useWorkspace: () => mocks.workspace,
}));

// 【補足】トップレベル await による動的 import。vi.mock の登録後に読み込むことで、モック適用済みのフックを得る。
const {
  useSessionCatalogQuery,
  useSessionCatalogQueries,
  useSessionCatalogController,
  useSessionActivePromptState,
  useDaemonActivePromptBridge,
  useWebShellSessions,
} = await import('./session-catalog-hooks');

let root: Root;
let container: HTMLDivElement;
let legacy: ReturnType<typeof vi.fn>;

// 各テストの前に、旧ルート（legacy）の一覧取得 listWorkspaceSessionsPage をモック関数 legacy にした
// クライアントを作り直す。workspaceByCwd は「ワークスペース単位（qualified）」ルート用。
beforeEach(() => {
  legacy = vi.fn();
  mocks.setDaemonActivePrompt.mockReset();
  mocks.workspace.actions.deleteSession.mockReset();
  mocks.workspace.actions.deleteSessions.mockReset();
  mocks.workspace.actions.archiveSession.mockReset();
  mocks.workspace.actions.unarchiveSession.mockReset();
  mocks.workspace.client = {
    listWorkspaceSessionsPage: legacy,
    workspaceByCwd: vi.fn(() => ({
      listWorkspaceSessionsPage: vi.fn(),
    })),
  } as unknown as DaemonClient;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 固定のクエリ（legacy ルート、/work、25 件、アーカイブされていないもの）でカタログを自動読み込みし、
// 先頭のセッション ID を表示するだけの検証用コンポーネント。
// 【補足】useMemo で query オブジェクトの参照を固定し、描画のたびに別クエリとみなされないようにしている。
function QueryProbe({ id }: { id: string }) {
  const query = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'legacy',
      workspaceCwd: '/work',
      options: { pageSize: 25, archiveState: 'active' },
    }),
    [],
  );
  const result = useSessionCatalogQuery(
    mocks.workspace.client as DaemonClient,
    query,
    { autoLoad: true },
  );
  return <span data-testid={id}>{result.sessions[0]?.sessionId}</span>;
}

describe('session catalog hooks', () => {
  // StrictMode（開発時に副作用を二重実行する）下の 2 つの利用者と、アンマウント後の再マウントのすべてで、
  // 一覧取得リクエストが 1 回だけ共有されること（ストアのキャッシュが効いていること）を検証する。
  it('shares one request across StrictMode consumers and remounts', async () => {
    const response = deferred<DaemonSessionListPage>();
    legacy.mockReturnValue(response.promise);
    act(() => {
      root.render(
        <StrictMode>
          <QueryProbe id="first" />
          <QueryProbe id="second" />
        </StrictMode>,
      );
    });
    expect(legacy).toHaveBeenCalledTimes(1);

    await act(async () => {
      response.resolve({ sessions: [{ sessionId: 'shared' }] });
      await response.promise;
    });
    expect(container.textContent).toBe('sharedshared');

    act(() => root.unmount());
    root = createRoot(container);
    act(() => {
      root.render(
        <StrictMode>
          <QueryProbe id="remounted" />
        </StrictMode>,
      );
    });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('shared');
  });

  // 旧来の窓口 useWebShellSessions が、ページのメタデータ（nextCursor / liveMergeFailed / truncated）を
  // 落とさずに返すこと、そして現在のワークスペース（/primary）で一覧を取得することを検証する。
  // 【補足】`satisfies 型` は「値がその型に適合するか」だけを検査し、推論された型自体は変えない TypeScript の構文。
  it('provides the legacy Web Shell facade without dropping page metadata', async () => {
    legacy.mockResolvedValue({
      sessions: [{ sessionId: 'primary' }],
      nextCursor: 'next',
      liveMergeFailed: true,
      truncated: true,
    } satisfies DaemonSessionListPage);

    function FacadeProbe() {
      const result = useWebShellSessions({
        autoLoad: true,
        pageSize: 25,
        archiveState: 'active',
        sourceType: 'default',
      });
      return (
        <span>
          {result.sessions[0]?.sessionId}:{result.nextCursor}:
          {String(result.liveMergeFailed)}:{String(result.truncated)}
        </span>
      );
    }

    await act(async () => {
      root.render(<FacadeProbe />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacy).toHaveBeenCalledWith('/primary', {
      pageSize: 25,
      archiveState: 'active',
      sourceType: 'default',
    });
    expect(container.textContent).toBe('primary:next:true:true');
  });

  // 削除などの操作はワークスペースの actions を直接呼び（旧来の useSessions は使わない）、その後に
  // ストアの再同期（一覧の再取得）だけを行うこと。さらに MCP アプリの生成 UI（McpAppGeneratedUiOwnerContext）に対し:
  // - 削除の「前に」captureSessionDeletion を呼んで削除対象のワークスペースを記録し、
  // - 削除に成功した（removed / notFound の）セッションについてだけ無効化（invalidate）を通知し、
  // - 削除失敗や例外のときは通知しない
  // ことを検証する。【補足】mock.invocationCallOrder は呼び出し順の通し番号で、呼び出しの前後関係を確認できる。
  it('runs mutations directly and performs only the Store resynchronization', async () => {
    legacy.mockResolvedValue({ sessions: [{ sessionId: 'primary' }] });
    mocks.workspace.actions.deleteSession.mockResolvedValue(true);
    let facade: ReturnType<typeof useWebShellSessions> | undefined;
    const invalidateDeleted = vi.fn();
    const captureSessionDeletion = vi.fn(() => invalidateDeleted);

    function FacadeProbe() {
      facade = useWebShellSessions({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render(
        <McpAppGeneratedUiOwnerContext.Provider
          value={{
            scopeId: 'primary-scope',
            workspaceCwd: '/another-workspace',
            invalidate: vi.fn(),
            captureSessionDeletion,
            subscribeInvalidation: () => () => undefined,
          }}
        >
          <FacadeProbe />
        </McpAppGeneratedUiOwnerContext.Provider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(invalidateDeleted).not.toHaveBeenCalled();

    await act(async () => {
      await facade!.deleteSession('primary');
    });

    expect(mocks.workspace.actions.deleteSession).toHaveBeenCalledWith(
      'primary',
    );
    expect(
      mocks.useSessions.mock.results.at(-1)?.value.deleteSession,
    ).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(captureSessionDeletion).toHaveBeenCalledWith('/primary');
    expect(captureSessionDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.workspace.actions.deleteSession.mock.invocationCallOrder[0]!,
    );
    expect(invalidateDeleted).toHaveBeenCalledExactlyOnceWith(['primary']);

    invalidateDeleted.mockClear();
    mocks.workspace.actions.deleteSession.mockResolvedValue(false);
    await act(async () => {
      await facade!.deleteSession('failed');
    });
    expect(invalidateDeleted).not.toHaveBeenCalled();

    mocks.workspace.actions.deleteSessions.mockResolvedValue({
      removed: ['removed'],
      notFound: ['missing'],
      errors: [{ sessionId: 'failed', error: 'busy' }],
    });
    await act(async () => {
      await facade!.deleteSessions(['removed', 'missing', 'failed']);
    });
    expect(invalidateDeleted).toHaveBeenCalledExactlyOnceWith([
      'removed',
      'missing',
    ]);

    invalidateDeleted.mockClear();
    mocks.workspace.actions.deleteSessions.mockRejectedValue(
      new Error('offline'),
    );
    await act(async () => {
      await expect(facade!.deleteSessions(['failed'])).rejects.toThrow(
        'offline',
      );
    });
    expect(invalidateDeleted).not.toHaveBeenCalled();
  });

  // 再読み込み中で前回のページを保持している間は stale=true だがエラーではないこと。
  // 【補足】2 回目の応答は決して解決しない Promise（new Promise(() => {})）で「通信中」を再現している。
  it('forwards a page that is stale mid-refresh without an error', async () => {
    legacy
      .mockResolvedValueOnce({ sessions: [{ sessionId: 'primary' }] })
      .mockReturnValueOnce(new Promise(() => {}));
    let facade: ReturnType<typeof useWebShellSessions> | undefined;

    function FacadeProbe() {
      facade = useWebShellSessions({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render(<FacadeProbe />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(facade!.stale).toBe(false);
    act(() => {
      void facade!.reload();
    });
    // Retained while the refresh is in flight: not a fresh answer, and not
    // an error either.
    // 再取得が通信中の間も保持される: 新しい答えではないが、エラーでもない。
    expect(facade!.stale).toBe(true);
    expect(facade!.error).toBeUndefined();
  });

  // 一覧取得が失敗しても、旧来の reload() の契約（例外を投げず undefined を返す）を守ること。
  it('keeps the legacy reload contract when a list request fails', async () => {
    legacy.mockRejectedValue(new Error('offline'));
    let facade: ReturnType<typeof useWebShellSessions> | undefined;

    function FacadeProbe() {
      facade = useWebShellSessions();
      return null;
    }

    act(() => root.render(<FacadeProbe />));
    let result: unknown;
    await act(async () => {
      result = await facade!.reload();
    });
    expect(result).toBeUndefined();
  });

  // ターン完了（turnCompleted）の扱いが、ライブ状態の購読（所有権）の有無で切り替わること:
  // - 購読なし: 旧来どおりワークスペースを無効化し、再取得を予約する（一覧の再スキャン）
  // - 購読あり（retainWorkspaceLiveState）: 再取得はせず、セッションの活動記録だけを更新する
  it('routes turn completions by live-state ownership', () => {
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    let controller: ReturnType<typeof useSessionCatalogController> | undefined;

    function ControllerProbe() {
      controller = useSessionCatalogController(client);
      return null;
    }

    act(() => root.render(<ControllerProbe />));
    const record = vi.spyOn(store, 'recordSessionActivity');
    const invalidate = vi.spyOn(store, 'invalidateWorkspace');
    const schedule = vi.spyOn(store, 'scheduleWorkspaceRefresh');

    // Without live-state ownership the legacy rescan path stays. （ライブ状態の所有権が無い場合は、旧来の再スキャン経路のまま）
    act(() => controller!.turnCompleted('/w', 'sess-1'));
    expect(invalidate).toHaveBeenCalledWith('/w');
    expect(schedule).toHaveBeenCalledWith('/w');
    expect(store.snapshotSessionActivity('/w')).toBeUndefined();

    invalidate.mockClear();
    schedule.mockClear();
    const releaseLiveState = store.retainWorkspaceLiveState('/w');
    act(() => controller!.turnCompleted('/w', 'sess-1'));
    expect(record).toHaveBeenCalledWith('/w', 'sess-1');
    expect(store.snapshotSessionActivity('/w')?.get('sess-1')).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    releaseLiveState();
  });
});

// useSessionActivePromptState: 「このセッションが応答生成中か」を返すフックのテスト（Issue #9487）。
// 戻り値の authoritative は「この答えでターン完了を確定してよいか」を表す。
describe('useSessionActivePromptState (#9487)', () => {
  // ワークスペース単位（qualified）ルートの一覧取得が、指定したセッション群を返すように設定するヘルパー。
  function setQualifiedPage(sessions: unknown[]): ReturnType<typeof vi.fn> {
    const listPage = vi.fn().mockResolvedValue({ sessions });
    (mocks.workspace.client as { workspaceByCwd: unknown }).workspaceByCwd =
      vi.fn(() => ({ listWorkspaceSessionsPage: listPage }));
    return listPage;
  }

  // 指定セッションの hasActivePrompt を表示する検証用コンポーネント。
  function ActivePromptProbe({ sessionId = 'sess-1' }: { sessionId?: string }) {
    const { hasActivePrompt } = useSessionActivePromptState(
      mocks.workspace.client as DaemonClient,
      '/work',
      sessionId,
    );
    return <span>{String(hasActivePrompt)}</span>;
  }

  // ライブ状態の購読中は、一覧（カタログ）の読み込みを行わないこと（ライブ状態があれば一覧は不要なため）。
  it('does not load the catalog while live-state is retained', async () => {
    const listPage = setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const store = getSessionCatalogStore(
      mocks.workspace.client as DaemonClient,
    );
    const releaseLiveState = store.retainWorkspaceLiveState('/work');

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(listPage).not.toHaveBeenCalled();
    expect(container.textContent).toBe('false');
    releaseLiveState();
  });

  // ライブ状態の購読が無ければ、フォールバックとして一覧を読み込み、その hasActivePrompt を使うこと。
  it('loads the catalog fallback when live-state is not retained', async () => {
    const listPage = setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(listPage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('true');
  });

  // daemon のライブ状態のスナップショットがあれば、一覧ページより優先されること。
  it('prefers the daemon live-state snapshot over a catalog page', async () => {
    setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // No live-state snapshot yet: the catalog page fallback answers. （ライブ状態のスナップショットがまだ無い: 一覧ページのフォールバックが答える）
    expect(container.textContent).toBe('true');

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    // Live state is authoritative even when it disagrees with the page. （ライブ状態は、一覧ページと食い違っていても正とする）
    expect(container.textContent).toBe('false');

    act(() => {
      store.applyLiveState('/work', []);
    });
    // A session absent from the live response has no active prompt. （ライブ状態の応答に含まれないセッションは、応答生成中ではない）
    expect(container.textContent).toBe('false');
  });

  // ワークスペースを網羅したライブ状態の応答が届くまでは authoritative=false であること。
  it('is not authoritative until a live-state response covers the workspace', async () => {
    // `authoritative` gates settling a running turn: an answer that is only a
    // catalog page, or no answer at all, must never settle one.
    // `authoritative` は実行中のターンを完了と確定させるかどうかを制御する: 一覧ページだけの答えや、
    // 答えが無い状態で、ターンを完了させてはならない。
    const listPage = vi.fn(
      () =>
        new Promise<{ sessions: unknown[] }>(() => {
          // never resolves: the fallback page is still in flight （決して解決しない: フォールバックのページはまだ通信中）
        }),
    );
    (mocks.workspace.client as { workspaceByCwd: unknown }).workspaceByCwd =
      vi.fn(() => ({ listWorkspaceSessionsPage: listPage }));
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    function KnownProbe() {
      const state = useSessionActivePromptState(client, '/work', 'sess-1');
      return <span>{`${state.hasActivePrompt}/${state.authoritative}`}</span>;
    }

    await act(async () => {
      root.render(<KnownProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false/false');

    act(() => {
      store.applyLiveState('/work', []);
    });
    // A live-state response that covers the workspace answers definitively:
    // absent from it means the session has no prompt in flight.
    // ワークスペースを網羅したライブ状態の応答は確定的に答える: 応答に含まれないセッションは、処理中のプロンプトが無い。
    expect(container.textContent).toBe('false/true');
  });

  // 既にライブ状態で網羅しているワークスペースでも、セッション単位のフラグ変化に追従して再描画されること。
  it('tracks a live flip for a workspace it is already covering', async () => {
    // Regression: the subscription used to expose only "does this workspace
    // have live state", which stays true across polls — so useSyncExternalStore
    // bailed out of re-rendering on the one change that matters, and the reader
    // kept serving a stale answer through exactly the silent gaps this signal
    // exists to cover.
    // 回帰テスト: 以前の購読は「このワークスペースにライブ状態があるか」だけを公開しており、それはポーリングを
    // またいで true のままなので、useSyncExternalStore（外部ストア購読用の React フック）は肝心の変化に対して
    // 再描画を省略してしまい、このシグナルが埋めるはずの空白期間に古い答えを返し続けていた。
    setQualifiedPage([]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    const live = (hasActivePrompt: boolean) => [
      {
        sessionId: 'sess-1',
        clientCount: 1,
        hasActivePrompt,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ];

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // Establish live-state coverage first, so hasLiveSessions is already true. （先にライブ状態の網羅を確立し、hasLiveSessions を true にしておく）
    act(() => {
      store.applyLiveState('/work', live(false));
    });
    expect(container.textContent).toBe('false');
    // Now only the per-session flag flips. （ここではセッション単位のフラグだけが変わる）
    act(() => {
      store.applyLiveState('/work', live(true));
    });
    expect(container.textContent).toBe('true');
  });

  // useDaemonActivePromptBridge は、確定的な（authoritative な）ライブ状態だけをプロバイダーへ通知すること。
  // 確定前は undefined を、ライブ状態が届いたら true / false を（最後の引数には applyLiveState に渡されたリクエスト開始時刻 requestStartedAt を）渡す。
  it('publishes only authoritative live prompt state to the provider', async () => {
    setQualifiedPage([]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    function BridgeProbe({ sessionId = 'sess-1' }: { sessionId?: string }) {
      const active = useDaemonActivePromptBridge(client, '/work', sessionId);
      return <span>{String(active)}</span>;
    }

    await act(async () => {
      root.render(<BridgeProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      undefined,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    expect(container.textContent).toBe('true');
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      true,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    act(() => {
      store.applyLiveState('/work', [], 123);
    });
    expect(container.textContent).toBe('false');
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      123,
    );
  });

  // 別のセッションに切り替えた直後は、以前のキャッシュ済みの「アイドル」の答えを通知せず、
  // 新しいセッションを含む新しいポーリング結果が届いてから通知すること（誤ってターン完了にしないため）。
  it('withholds a cached idle answer until a fresh poll covers the new session', async () => {
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);
    const live = [
      {
        sessionId: 'sess-1',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
      {
        sessionId: 'sess-2',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
      },
    ];

    function BridgeProbe({ sessionId }: { sessionId: string }) {
      useDaemonActivePromptBridge(client, '/work', sessionId);
      return null;
    }

    act(() => root.render(<BridgeProbe sessionId="sess-1" />));
    act(() => store.applyLiveState('/work', live));
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-1',
      },
      undefined,
      undefined,
    );

    const callsBeforeSwitch = mocks.setDaemonActivePrompt.mock.calls.length;
    act(() => root.render(<BridgeProbe sessionId="sess-2" />));
    expect(mocks.setDaemonActivePrompt).toHaveBeenCalledTimes(
      callsBeforeSwitch,
    );

    act(() => store.applyLiveState('/work', live));
    expect(mocks.setDaemonActivePrompt).toHaveBeenLastCalledWith(
      false,
      {
        workspaceCwd: '/work',
        sessionId: 'sess-2',
      },
      undefined,
      undefined,
    );
  });

  // 上限付きのフォールバック一覧ページでは、決してターンを完了と確定させないこと。
  it('never lets the bounded fallback page settle a turn', async () => {
    // The catalog page is bounded and refetched on any invalidation, so a
    // running session can drop off it and come back. Lighting the indicator
    // from the page is fine; letting it settle a turn is the #9487 bug, so the
    // page answer is never authoritative — present or absent.
    // 一覧ページは件数に上限があり、無効化のたびに再取得されるので、実行中のセッションがページから外れたり
    // 戻ったりしうる。ページを根拠にインジケーターを点灯するのはよいが、ターンを完了させるのは #9487 の不具合なので、
    // ページの答えは（含まれていても、いなくても）決して確定的ではない。
    setQualifiedPage([
      { sessionId: 'sess-1', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    const client = mocks.workspace.client as DaemonClient;

    function AuthorityProbe() {
      const state = useSessionActivePromptState(client, '/work', 'sess-1');
      return <span>{`${state.hasActivePrompt}/${state.authoritative}`}</span>;
    }

    await act(async () => {
      root.render(<AuthorityProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    // The row lights the indicator, but carries no settling power. （行はインジケーターを点灯させるが、ターンを完了させる力は持たない）
    expect(container.textContent).toBe('true/false');

    // The row falls off a refetched first page: still not authoritative, so
    // nothing downstream can read this as "the turn ended".
    // 再取得した 1 ページ目から行が外れた: それでも確定的ではないので、下流で「ターンが終わった」と読まれることはない。
    setQualifiedPage([
      { sessionId: 'other', workspaceCwd: '/work', hasActivePrompt: true },
    ]);
    act(() => {
      getSessionCatalogStore(client).invalidateWorkspace('/work');
    });
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false/false');
  });

  // 読み込んだ一覧ページに含まれないセッションでも、ライブ状態なら応答生成中を検出できること。
  it('sees an active prompt the loaded catalog page does not contain', async () => {
    // The connected session fell off the bounded first page (20+ fresher
    // sessions): only the live-state snapshot can still see it.
    // 接続中のセッションが上限付きの 1 ページ目から外れた（より新しいセッションが 20 件以上ある）:
    // それを見られるのはライブ状態のスナップショットだけである。
    setQualifiedPage([
      { sessionId: 'other', workspaceCwd: '/work', hasActivePrompt: false },
    ]);
    const client = mocks.workspace.client as DaemonClient;
    const store = getSessionCatalogStore(client);

    await act(async () => {
      root.render(<ActivePromptProbe />);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(container.textContent).toBe('false');

    act(() => {
      store.applyLiveState('/work', [
        {
          sessionId: 'sess-1',
          clientCount: 1,
          hasActivePrompt: true,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
        },
      ]);
    });
    expect(container.textContent).toBe('true');
  });

  // ターン完了時に hasActivePrompt を楽観的に false にした後、その後の再取得がすべて失敗しても、
  // 古い true を復活させないこと。また、エラー時の再試行タイマーにより一覧の照合が続くこと。
  // 【補足】vi.useFakeTimers() で setTimeout 等を偽の時計に置き換え、advanceTimersByTimeAsync で時間を進める。
  it('keeps a turn-completion clear when every clearing refresh fails', async () => {
    vi.useFakeTimers();
    try {
      legacy
        .mockResolvedValueOnce({
          sessions: [
            { sessionId: 'sess-1', workspaceCwd: '/w', hasActivePrompt: true },
          ],
        })
        .mockRejectedValue(new Error('offline'));
      const client = mocks.workspace.client as DaemonClient;
      let controller: ReturnType<typeof useSessionCatalogController>;
      let latestFlag: boolean | undefined;

      function Probe() {
        controller = useSessionCatalogController(client);
        const result = useSessionCatalogQuery(
          client,
          { routeKind: 'legacy', workspaceCwd: '/w', options: {} },
          { autoLoad: true },
        );
        latestFlag = result.sessions[0]?.hasActivePrompt;
        return null;
      }

      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(latestFlag!).toBe(true);

      act(() => controller!.turnCompleted('/w', 'sess-1'));
      // The optimistic clear lands ahead of any refresh. （楽観的なクリアは、どの再取得よりも先に反映される）
      expect(latestFlag!).toBe(false);

      // Trailing refresh and error retries all fail (daemon restart window):
      // they must refresh the PAGE, never resurrect the stale true.
      // 後続の再取得とエラー再試行がすべて失敗する（daemon 再起動中の時間帯）: それらはページを更新しなければならないが、
      // 古い true を復活させてはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          SESSION_CATALOG_TRAILING_REFRESH_MS + 10,
        );
      });
      expect(latestFlag!).toBe(false);
      const callsAfterTrailing = legacy.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_CATALOG_ERROR_RETRY_MS + 10);
      });
      // The autoLoad subscription arms the store's error-retry timer, so the
      // catalog keeps reconciling instead of freezing on the failed refresh.
      // autoLoad の購読がストアのエラー再試行タイマーを動かすので、カタログは失敗した再取得で固まらずに照合を続ける。
      expect(legacy.mock.calls.length).toBeGreaterThan(callsAfterTrailing);
      expect(latestFlag!).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // 複数クエリを購読するとき、ポーリング対象の判定（pollQueries）がクエリごとに独立に適用されること。
  // ここでは 1 つ目（cursor なし＝最新ページ）だけを 30 秒ごとに再取得し、履歴ページ（cursor: 'history'）は再取得しない。
  it('applies the polling predicate independently to each query', async () => {
    vi.useFakeTimers();
    try {
      legacy.mockResolvedValue({ sessions: [] });
      const client = mocks.workspace.client as DaemonClient;
      const queries: SessionCatalogQuery[] = [
        { routeKind: 'legacy', workspaceCwd: '/work', options: {} },
        {
          routeKind: 'legacy',
          workspaceCwd: '/work',
          options: { cursor: 'history' },
        },
      ];
      function Probe() {
        useSessionCatalogQueries(client, queries, {
          autoLoad: true,
          pollIntervalMs: 30_000,
          pollQueries: (_query, index) => index === 0,
        });
        return null;
      }
      await act(async () => {
        root.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(legacy).toHaveBeenCalledTimes(2);
      legacy.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(legacy).toHaveBeenCalledTimes(1);
      expect(legacy.mock.calls[0]?.[1]?.cursor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
