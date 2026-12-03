// @vitest-environment jsdom

import { act, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
  DaemonSessionListPage,
  DaemonWorkspaceSessionLiveState,
} from '@qwen-code/sdk/daemon';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from './session-catalog-hooks';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from './session-catalog-store';
import {
  SESSION_LIVE_STATE_ERROR_RETRY_MS,
  SESSION_LIVE_STATE_POLL_MS,
  SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
  SESSION_LIVE_STATE_STALE_AFTER_FAILURES,
  useWorkspaceSessionLiveState,
} from './workspace-session-live-state';

import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';

// 【補足】このファイルの役割: workspace-session-live-state.ts の React フック
// useWorkspaceSessionLiveState() を検証する結合寄りのテスト。
// このフックは Web Shell のサイドバー等が使うもので、ワークスペースごとに
// 1. デーモンの「ライブ状態（live-state）」API を定期ポーリングし（既定 5 秒）、
//    実行中ターン・権限待ちなどの揮発的な状態をセッション一覧ストアへ反映する。
// 2. live-state に含まれるカタログ版数（catalogVersion = generation + revision）が
//    前回受理した版数と違うときだけ、重いセッション一覧の全件取得（reconcile）を行う。
// 3. 失敗時のバックオフ、全件取得のクールダウン、タブ非表示時の停止、
//    連続失敗時のスナップショット破棄（stale 化）などで、デーモン負荷と表示の正しさを両立する。
// テストでは DaemonClient をモックし、偽タイマー（vi.useFakeTimers）で時間を進めて
// 「何回 API が呼ばれたか」と「画面に何が表示されたか」を検証する。
// 関連: session-catalog-store.ts（状態の保存先）、session-catalog-hooks.ts（一覧の購読フック）。

// 【補足】React 18+ の act() を警告なしで使うためのフラグ。テスト環境であることを React に伝える。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】デーモンの live-state 応答（DaemonWorkspaceSessionLiveState）を作るヘルパー。
// - revision: カタログ版数。前回と変わると全件 reconcile のきっかけになる。
// - hasActivePrompt: ターン実行中か（テストを簡単にするため権限待ちフラグも同じ値にする）。
// - updatedAt: セッションの最終更新時刻（ウォーターマーク）。省略時はプロパティ自体を入れない
//   （古いサーバーが updatedAt を返さないケースを再現するため）。
function liveState(
  revision: number,
  hasActivePrompt = false,
  updatedAt?: string,
): DaemonWorkspaceSessionLiveState {
  return {
    v: 1,
    catalogVersion: { generation: 'generation-a', revision },
    sessions: [
      {
        sessionId: 'session-a',
        clientCount: 1,
        hasActivePrompt,
        isWaitingForPermission: hasActivePrompt,
        isWaitingForUserQuestion: false,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      },
    ],
  };
}

// 【補足】セッション一覧 API（listWorkspaceSessionsPage）のモック応答。
// session-a の 1 行だけを返す。isWaitingForPermission を持たないので、
// live-state が適用されるまで表示上は undefined になる点がいくつかのテストで使われる。
function sessionPage(): DaemonSessionListPage {
  return {
    sessions: [
      {
        sessionId: 'session-a',
        workspaceCwd: '/work',
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  };
}

// 【補足】購読するカタログのクエリ。'legacy' ルートで /work のアクティブ（未アーカイブ）セッションを
// 1 ページ 100 件で取得する。store.getSnapshot(query) で結果を読み出すキーにもなる。
const query: SessionCatalogQuery = {
  routeKind: 'legacy',
  workspaceCwd: '/work',
  options: { pageSize: 100, archiveState: 'active' },
};

describe('useWorkspaceSessionLiveState', () => {
  let root: Root;
  let container: HTMLDivElement;
  let listSessions: ReturnType<typeof vi.fn>;
  let getLiveState: ReturnType<typeof vi.fn>;
  let listGroups: ReturnType<typeof vi.fn>;
  let client: DaemonClient;
  let controller: ReturnType<typeof useSessionCatalogController>;

  // 【補足】各テスト前の準備:
  // - 偽タイマーと固定の現在時刻で、ポーリング間隔やクールダウンを決定的に検証できるようにする。
  // - console.warn は失敗系テストでノイズになるので黙らせる。
  // - DaemonClient は必要なメソッドだけを vi.fn() で用意し、as unknown as で型を合わせる
  //   （Java の Mockito でインターフェースの一部だけスタブするのに近い）。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-17T00:00:00.000Z'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    listSessions = vi.fn().mockResolvedValue(sessionPage());
    getLiveState = vi.fn().mockResolvedValue(liveState(1));
    listGroups = vi.fn().mockResolvedValue({
      groups: [],
      colorOptions: [],
    } satisfies DaemonSessionGroupCatalog);
    client = {
      listWorkspaceSessionsPage: listSessions,
      getWorkspaceSessionLiveState: getLiveState,
      workspaceByCwd: vi.fn(() => ({
        listWorkspaceSessionsPage: listSessions,
        listSessionGroups: listGroups,
      })),
    } as unknown as DaemonClient;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  // 【補足】アンマウントしてフックのクリーンアップ（タイマー解除・retain の解放）を走らせ、
  // 実タイマーとモックを元に戻す。これを怠ると次のテストにポーリングが漏れる。
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】テスト用の最小コンポーネント。実際の画面と同じく
  // (1) useSessionCatalogQuery で一覧を購読し、(2) useWorkspaceSessionLiveState でポーリングする。
  // 表示は「hasActivePrompt:isWaitingForPermission:先頭グループ名」の 1 行で、
  // container.textContent を見るだけで状態を検証できるようにしている。
  // organizationEnabled=true のときだけグループ（セッションのフォルダ分け）も取得対象にする。
  function Probe({
    organizationEnabled = false,
    sourceType,
    pollIntervalMs,
  }: {
    organizationEnabled?: boolean;
    sourceType?: string;
    pollIntervalMs?: number;
  }) {
    const activeQuery = useMemo<SessionCatalogQuery>(
      () => ({
        ...query,
        options: { ...query.options, sourceType },
      }),
      [sourceType],
    );
    const catalog = useSessionCatalogQuery(client, activeQuery);
    controller = useSessionCatalogController(client);
    const groupCatalogs = useWorkspaceSessionLiveState(client, {
      enabled: true,
      pollIntervalMs,
      workspaceCwds: ['/work'],
      groupWorkspaceCwds: organizationEnabled ? ['/work'] : [],
    });
    const session = catalog.sessions[0];
    return (
      <span>
        {String(session?.hasActivePrompt)}:
        {String(session?.isWaitingForPermission)}:
        {groupCatalogs.get('/work')?.groups[0]?.name ?? 'no-group'}
      </span>
    );
  }

  // 【補足】Probe を描画し、マイクロタスク（Promise の後続処理）を数回進めて
  // 初回ポーリングと一覧取得が完了するまで待つヘルパー。
  // availability を渡すとデーモンの稼働状態（オンライン/オフライン）を外から制御できる。
  async function renderProbe(
    organizationEnabled = false,
    sourceType?: string,
    pollIntervalMs?: number,
    availability?: ReturnType<typeof offlineDaemon>['availability'],
  ): Promise<void> {
    await act(async () => {
      root.render(
        <DaemonAvailabilityContext.Provider value={availability}>
          <Probe
            organizationEnabled={organizationEnabled}
            sourceType={sourceType}
            pollIntervalMs={pollIntervalMs}
          />
        </DaemonAvailabilityContext.Provider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  // 【補足】初回マウント時は live-state を 2 回読む（liveA → 一覧取得 → liveB の確認ハンドシェイク）。
  // その後は既定 5 秒ちょうどで 3 回目が来ることを、4,999ms と 5,000ms の境界で確認する。
  it('defaults to five seconds between periodic live-state requests', async () => {
    await renderProbe();
    expect(getLiveState).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(4_999));
    expect(getLiveState).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(getLiveState).toHaveBeenCalledTimes(3);
  });

  // 【補足】ポーリング間隔だけを 5 秒→10 秒に変えたとき、
  // - ライブ状態の retain を解放しない（isWorkspaceLiveStateEnabled が true のまま）
  // - 一覧の再取得（rescan）をしない
  // - 実行中のリクエストと重複して新しいリクエストを出さない（inFlight ガード）
  // ことを検証する。最後にアンマウントするとポーリングが止まり retain も外れることも確認する。
  it('changes the interval without releasing state, rescanning, or overlapping an in-flight request', async () => {
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);
    let resolveLive!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLive = resolve;
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(getLiveState).toHaveBeenCalledTimes(3);

    await renderProbe(false, undefined, 10_000);
    expect(store.isWorkspaceLiveStateEnabled('/work')).toBe(true);
    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(getLiveState).toHaveBeenCalledTimes(3);
    await act(async () => resolveLive(liveState(1, true)));
    expect(container.textContent).toBe('true:true:no-group');
    await act(async () => vi.advanceTimersByTimeAsync(9_999));
    expect(getLiveState).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(getLiveState).toHaveBeenCalledTimes(4);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);

    act(() => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(getLiveState).toHaveBeenCalledTimes(4);
    expect(store.isWorkspaceLiveStateEnabled('/work')).toBe(false);
  });

  // 【補足】間隔が 30 秒でも、ローカル操作によるリフレッシュ要求（wake）では
  // 次のタイマーを待たずに即座にポーリングすることを確認する。
  it('refreshes immediately on a local wake even with a thirty-second interval', async () => {
    await renderProbe(false, undefined, 30_000);
    const initialRequests = getLiveState.mock.calls.length;
    await act(async () => {
      getSessionCatalogStore(client).requestWorkspaceLiveStateRefresh('/work');
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(initialRequests);
  });

  // 【補足】応答が遅れても「リクエストを開始した時刻」（performance.now() の値）が
  // ストアに記録されることを確認する。応答時刻を使うと、その間に起きた変化より
  // 古い情報を新しいものと誤認するため、開始時刻を基準にする必要がある。
  it('retains request start time when a live-state response is delayed', async () => {
    await renderProbe();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    let resolve!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((done) => {
          resolve = done;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    clock.mockReturnValue(200);
    await act(async () => {
      resolve(liveState(1));
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    expect(
      getSessionCatalogStore(client).getLiveSessionRequestStartedAt('/work'),
    ).toBe(100);
  });

  // 【補足】初回に版数で守られた一覧取得を 1 回だけ行ったあとは、版数が変わらない限り
  // live-state だけをポーリングし、一覧やグループは再取得しないことを確認する。
  // それでも hasActivePrompt の変化は live-state 経由で表示に反映される。
  it('polls only live-state after the initial version-fenced catalog load', async () => {
    let active = false;
    getLiveState.mockImplementation(async () => liveState(1, active));
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;
    expect(initialCatalogRequests).toBe(1);
    expect(getLiveState).toHaveBeenCalledTimes(2);

    active = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests);
    expect(listGroups).not.toHaveBeenCalled();
    expect(container.textContent).toBe('true:true:no-group');
  });

  // 【補足】ターン開始（promptAdmitted）では一覧を再取得しないこと、
  // ターン完了（turnCompleted）で live 行に updatedAt がない場合は
  // クールダウン付きの全件 reconcile にフォールバックし、1 ウィンドウ 1 回に制限されることを確認する。
  it('does not rescan the catalog for prompt admission, and rate-limits unusable-watermark completions', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const catalogRequests = listSessions.mock.calls.length;

    act(() => controller.promptAdmitted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);

    // The live rows carry no updatedAt (old server / no running terminal
    // yet), so completions fall back to the rate-limited reconcile path:
    // one rescan per cooldown window.
    //
    // 日本語
    // live 行に updatedAt がない（古いサーバー、またはまだ実行中ターミナルがない）ため、
    // 完了通知はレート制限付きの reconcile 経路にフォールバックする:
    // クールダウン 1 ウィンドウにつき再スキャン 1 回。
    act(() => {
      controller.turnCompleted('/work', 'session-a');
      controller.turnCompleted('/work', 'session-a');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);

    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    // Falling back must still resolve the pending completion — a leaked
    // entry would re-flag the invalidation on every poll and re-run a full
    // rescan once per cooldown window, forever.
    //
    // 日本語
    // フォールバックしても保留中の完了通知は解決（消化）しなければならない。
    // 残ったままだと毎回のポーリングで無効化フラグが立ち直し、
    // クールダウンごとに全件再スキャンが永遠に繰り返される。
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();
  });

  // 【補足】live 行に有効な updatedAt（ウォーターマーク）があれば、
  // ターン完了後の「最終更新時刻」は一覧の全件取得なしで直接反映できることを確認する。
  it('settles a turn completion from the live watermark without a catalog scan', async () => {
    let stamp = '2026-08-17T00:00:01.000Z';
    getLiveState.mockImplementation(async () => liveState(1, false, stamp));
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    stamp = '2026-08-17T00:00:05.000Z';
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );

    // Repeated completions keep settling in place — the full catalog scan
    // stays retired for the recency path.
    //
    // 日本語
    // 完了が繰り返されても同じ場所で解決され続ける。最新順（recency）の更新経路では
    // 全件カタログスキャンは使われないまま。
    stamp = '2026-08-17T00:00:07.000Z';
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:07.000Z',
    );
  });

  // 【補足】完了通知より前に開始していた（in-flight の）live-state 応答は、
  // その後に記録された新しい完了通知を解決してはいけないことを確認する。
  // 解決してしまうと、まだ反映されていない更新を「反映済み」と誤認する。
  it('does not let an in-flight response settle a newer completion', async () => {
    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:01.000Z'),
    );
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    let resolveInFlight!: (state: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    // The wake-driven request snapshots the first completion, then a second
    // completion lands while that request is in flight.
    //
    // 日本語
    // wake で発行されたリクエストは 1 回目の完了をスナップショットし、
    // そのリクエストの実行中に 2 回目の完了が届く。
    act(() => controller.turnCompleted('/work', 'session-a'));
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      resolveInFlight(liveState(1, false, '2026-08-17T00:00:02.000Z'));
      await Promise.resolve();
      await Promise.resolve();
    });

    // The stale response must leave the newer completion pending.
    // 古い応答は新しい方の完了を保留のまま残さなければならない。
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:03.000Z'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  // 【補足】完了したセッションが読み込み済みページに存在しない場合は、
  // ウォーターマークがあっても直接反映できないので全件 reconcile にフォールバックすることを確認する。
  it('falls back to the rate-limited reconcile when the completed session is not loaded', async () => {
    getLiveState.mockImplementation(async () => ({
      ...liveState(1),
      sessions: [
        ...liveState(1).sessions,
        {
          sessionId: 'session-unloaded',
          clientCount: 1,
          hasActivePrompt: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          updatedAt: '2026-08-17T00:00:05.000Z',
        },
      ],
    }));
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;

    // The row carries a valid watermark but is absent from the loaded
    // active page, so recency must come from a full reconcile.
    //
    // 日本語
    // 行には有効なウォーターマークがあるが、読み込み済みのアクティブページにないため、
    // 最新順の情報は全件 reconcile から得る必要がある。
    act(() => controller.turnCompleted('/work', 'session-unloaded'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();

    // With the completion resolved, an idle cooldown window must stay quiet
    // — no further rescan may be re-triggered by leaked pending state.
    //
    // 日本語
    // 完了通知が解決された後は、何もないクールダウン期間は静かなままでなければならない。
    // 漏れた保留状態によって再スキャンが再び起動されてはならない。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
  });

  // 【補足】live-state 応答にそもそも含まれないセッションの完了通知もフォールバックすることを確認する。
  it('falls back when the completed session is absent from the live response', async () => {
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;

    // The live response only ever lists session-a; a completion for a
    // session the daemon no longer reports live must fall back.
    //
    // 日本語
    // live 応答は常に session-a しか返さない。デーモンがもうライブとして報告していない
    // セッションの完了はフォールバックしなければならない。
    act(() => controller.turnCompleted('/work', 'session-ghost'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
    expect(
      getSessionCatalogStore(client).snapshotSessionActivity('/work'),
    ).toBeUndefined();
  });

  // 【補足】reconcile の途中で届いた完了通知は、reconcile 内部の liveB 読み取りでは解決せず、
  // 次の通常ポーリングで解決されることを確認する。
  it('keeps a completion pending across a reconcile and settles on the next poll', async () => {
    let revision = 1;
    let stamp: string | undefined = undefined;
    getLiveState.mockImplementation(async () =>
      liveState(revision, false, stamp),
    );
    await renderProbe();
    const store = getSessionCatalogStore(client);

    // A version bump past the cooldown window starts a reconcile whose
    // staged catalog fetch is held open.
    //
    // 日本語
    // クールダウン期間を過ぎて版数が上がると reconcile が始まり、
    // その一覧取得（staged catalog fetch）を未解決のまま止めておく。
    let releaseStaged!: (page: DaemonSessionListPage) => void;
    listSessions.mockImplementationOnce(
      () =>
        new Promise<DaemonSessionListPage>((resolve) => {
          releaseStaged = resolve;
        }),
    );
    revision = 2;
    stamp = '2026-08-17T00:00:05.000Z';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });

    // The completion lands while the reconcile is in flight; its liveB read
    // must not settle it (the staged page it commits may be staler than the
    // liveB watermark).
    //
    // 日本語
    // reconcile の実行中に完了通知が届く。reconcile の liveB 読み取りで解決してはならない
    // （コミットされる一覧ページが liveB のウォーターマークより古い可能性があるため）。
    act(() => controller.turnCompleted('/work', 'session-a'));
    const liveReadsBeforeRelease = getLiveState.mock.calls.length;
    await act(async () => {
      releaseStaged(sessionPage());
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    });
    // The reconcile's liveB read has happened, yet the completion is still
    // pending — only a direct poll read may settle it.
    //
    // 日本語
    // reconcile の liveB 読み取りは済んだが、完了はまだ保留のまま。
    // 解決できるのは通常ポーリングでの直接の読み取りだけ。
    expect(getLiveState.mock.calls.length).toBeGreaterThan(
      liveReadsBeforeRelease,
    );
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:05.000Z',
    );
  });

  // 【補足】live-state 取得が失敗しても完了通知は失われず、エラーバックオフ後の
  // 復旧ポーリングで解決されることを確認する（一覧の全件取得も不要）。
  it('keeps a completion pending across a live-state failure and settles after recovery', async () => {
    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:01.000Z'),
    );
    await renderProbe();
    const catalogRequests = listSessions.mock.calls.length;
    const store = getSessionCatalogStore(client);

    getLiveState.mockRejectedValueOnce(new Error('offline'));
    act(() => controller.turnCompleted('/work', 'session-a'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The failed request settles nothing; the completion waits out the
    // error backoff.
    //
    // 日本語
    // 失敗したリクエストは何も解決しない。完了通知はエラーバックオフが明けるのを待つ。
    expect(
      store.snapshotSessionActivity('/work')?.get('session-a'),
    ).toBeDefined();

    getLiveState.mockImplementation(async () =>
      liveState(1, false, '2026-08-17T00:00:06.000Z'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.snapshotSessionActivity('/work')).toBeUndefined();
    expect(store.getSnapshot(query).page?.sessions[0]?.updatedAt).toBe(
      '2026-08-17T00:00:06.000Z',
    );
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  // 【補足】ローカルでセッションを作成した直後は一覧を 1 回だけ再取得し、
  // その後のポーリングで 2 回目の全件スキャンを予約しないことを確認する。
  it('does not schedule a second catalog scan after a local session creation', async () => {
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS / 2);
    });

    act(() => controller.sessionCreated('/work', 'session-b'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS / 2);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);
  });

  // 【補足】表示するソース種別（sourceType）を切り替えると、新しい購読が対話的リフレッシュを要求し、
  // live-state のハンドシェイク経由で新ソースの一覧を即座に取得することを確認する。
  it('reconciles a newly selected source through the live-state handshake', async () => {
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);

    // The new source subscription raises an interactive refresh request,
    // which wakes the loop immediately rather than waiting for a tick.
    //
    // 日本語
    // 新しいソースの購読は対話的リフレッシュ要求を出し、それが次の tick を待たずに
    // ポーリングループを即座に起こす。
    await renderProbe(false, 'channel');
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenLastCalledWith(
      '/work',
      expect.objectContaining({ sourceType: 'channel' }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】reconcile の前後で版数が食い違った（A/B 不一致: liveA=1, liveB=2）場合、
  // 末尾の再 reconcile（trailing）を 1 回だけ行い、版数が安定した後のグループ（New）だけを
  // 公開することを確認する。不一致時に取得した古いグループ（Old）は捨てられる。
  it('uses one trailing reconciliation for an A/B mismatch and publishes only the stable groups', async () => {
    const states = [liveState(1), liveState(2), liveState(2)];
    getLiveState.mockImplementation(async () => states.shift() ?? liveState(2));
    listGroups
      .mockResolvedValueOnce({
        groups: [{ id: 'old', name: 'Old', color: 'red' }],
        colorOptions: ['red'],
      })
      .mockResolvedValueOnce({
        groups: [{ id: 'new', name: 'New', color: 'blue' }],
        colorOptions: ['blue'],
      });

    await renderProbe(true);

    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('false:false:New');
  });

  // 【補足】ポーリングのたびに版数が上がり続ける（カタログが頻繁に変わる）状況でも、
  // 全件 reconcile はクールダウン（10 秒）あたり 1 セット（A/B 不一致の trailing 込みで 2 回取得）に
  // 制限されることを確認する。制限がないとデーモンに全件取得が殺到する。
  it('rate-limits full reconciliation during sustained catalog churn', async () => {
    let revision = 1;
    let churning = false;
    getLiveState.mockImplementation(async () =>
      liveState(churning ? ++revision : revision),
    );
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;

    churning = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
    const catalogRequestsAfterTrailingReload = listSessions.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS - SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(
      catalogRequestsAfterTrailingReload,
    );
  });

  // 【補足】明示的リフレッシュ（invalidateWorkspace）はクールダウンを飛び越えて即 reconcile するが、
  // その後の継続的な変化に対しては再びクールダウンが効くことを確認する。
  it('restores the cooldown after an explicit refresh meets sustained churn', async () => {
    let revision = 1;
    let churning = false;
    getLiveState.mockImplementation(async () =>
      liveState(churning ? ++revision : revision),
    );
    await renderProbe();
    const initialCatalogRequests = listSessions.mock.calls.length;

    churning = true;
    act(() => controller.invalidateWorkspace('/work'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
  });

  // 【補足】live-state が失敗したらエラー再試行間隔（30 秒）まで再リクエストしないが、
  // 一覧（カタログ）は捨てずに表示し続けることを確認する（初回はフォールバックで一覧を取得）。
  it('backs off after a live-state failure without dropping the catalog', async () => {
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await renderProbe();
    expect(container.textContent).toBe('false:undefined:no-group');
    expect(getLiveState).toHaveBeenCalledTimes(1);
    expect(listSessions).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS - SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(getLiveState).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(1);
    expect(container.textContent).toBe('false:false:no-group');
  });

  // 【補足】デーモン全体が停止している（共有の可用性チェックがオフライン）間はリクエストを送らないが、
  // 「失敗回数 × 再試行間隔」の時間が経てばライブ情報の権威（authority）を失効させることを確認する。
  // ポーリングが止まっている間は失敗回数が増えないため、別タイマーで失効させる必要がある。
  // 一覧の表示名などカタログ自体は残る。復旧すれば権威も戻り、短い停止ではタイマーがリセットされる。
  it('expires live authority during a sustained shared outage without sending requests', async () => {
    const { availability, server } = offlineDaemon();
    getLiveState.mockResolvedValue(liveState(1, true));
    try {
      await renderProbe(false, undefined, undefined, availability);
      const store = getSessionCatalogStore(client);
      const expiry =
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
        SESSION_LIVE_STATE_ERROR_RETRY_MS;
      await act(async () => availability.check(true));
      const reads = getLiveState.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(expiry - 1));
      expect(store.hasLiveSessions('/work')).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(store.hasLiveSessions('/work')).toBe(false);
      expect(getLiveState).toHaveBeenCalledTimes(reads);
      expect(store.getSnapshot(query).page?.sessions[0].displayName).toBe(
        'Session A',
      );
      server.healthy = true;
      await act(async () => availability.check(true));
      expect(store.hasLiveSessions('/work')).toBe(true);
      server.healthy = false;
      await act(async () => availability.check(true));
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      server.healthy = true;
      await act(async () => availability.check(true));
      await act(async () => vi.advanceTimersByTimeAsync(expiry));
      expect(store.hasLiveSessions('/work')).toBe(true);
    } finally {
      availability.dispose();
    }
  });

  it('drops the retained snapshot once the channel stops answering', async () => {
    // A blip keeps the last-known state — one failed request must not disturb a
    // running turn. Sustained failure is different: retaining the snapshot lets
    // a reader vouch for a turn nobody can confirm, so a pane can show a dead
    // daemon's turn as running for the life of the tab (#9487).
    //
    // 日本語
    // 一時的な不調（blip）では最後の既知状態を保持する。1 回の失敗で実行中のターンを乱してはならない。
    // 継続的な失敗は別: スナップショットを保持し続けると、誰も確認できないターンを
    // 「実行中」と保証してしまい、停止したデーモンのターンがタブを閉じるまで実行中に見える（#9487）。
    await renderProbe();
    const store = getSessionCatalogStore(client);
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
          (SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS),
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(false);

    // A poll that answers again restores the authority.
    // 再び応答するようになったポーリングで権威が戻る。
    getLiveState.mockResolvedValue(liveState(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    // Recovery must re-arm the full blip tolerance. If the streak were not
    // reset, the next single failure would still be at the threshold and drop
    // the snapshot again — authority would flap on every post-recovery blip.
    // Stay inside the error-retry window so the recovering poll cannot mask it.
    //
    // 日本語
    // 復旧時には blip 耐性を完全に戻さなければならない。連続失敗カウントがリセットされないと、
    // 次の 1 回の失敗で再び閾値に達してスナップショットが落ち、復旧後の blip ごとに権威が明滅する。
    // 復旧中のポーリングが結果を隠さないよう、エラー再試行ウィンドウ内に収める。
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 2);
    });
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  // 【補足】同じワークスペースを 2 つの Probe（＝2 つのポーラー）が監視しているとき、
  // 先に復旧した応答でスナップショットが戻った後、古い方のポーラーの失敗が届いても
  // 復旧済みのスナップショットを捨てないことを確認する（失敗カウントは復旧でリセット済み）。
  it('keeps a recovered snapshot when an older duplicate poller fails', async () => {
    getLiveState.mockResolvedValue(liveState(1, true));
    await act(async () => {
      root.render(
        <>
          <Probe />
          <Probe />
        </>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const store = getSessionCatalogStore(client);

    getLiveState.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_STALE_AFTER_FAILURES *
          (SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS),
      );
    });
    expect(store.hasLiveSessions('/work')).toBe(false);

    let resolveRecovery!: (state: DaemonWorkspaceSessionLiveState) => void;
    let rejectOlderPoll!: (error: Error) => void;
    getLiveState.mockReset();
    getLiveState
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveRecovery = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectOlderPoll = reject;
        }),
      );
    act(() => {
      vi.advanceTimersByTime(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    await act(async () => {
      resolveRecovery(liveState(1, true));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.hasLiveSessions('/work')).toBe(true);

    await act(async () => {
      rejectOlderPoll(new Error('stale poller'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  it('does not count interactive refreshes toward staleness', async () => {
    // Interactive refreshes bypass the error backoff, so they can fail seconds
    // apart. Counting them would drop the snapshot inside the very blip the
    // threshold exists to ride out — a user archiving a couple of sessions
    // during a 10s daemon restart would settle a running turn.
    //
    // 日本語
    // 対話的リフレッシュはエラーバックオフを迂回するので、数秒おきに失敗し得る。
    // それを数えると、閾値が乗り切るためにある blip の最中にスナップショットが落ちてしまう。
    // 例: 10 秒のデーモン再起動中にユーザーがセッションを 2 つアーカイブすると、実行中のターンが終了扱いになる。
    await renderProbe();
    const store = getSessionCatalogStore(client);
    expect(store.hasLiveSessions('/work')).toBe(true);

    getLiveState.mockRejectedValue(new Error('offline'));
    for (
      let attempt = 0;
      attempt <= SESSION_LIVE_STATE_STALE_AFTER_FAILURES;
      attempt += 1
    ) {
      await act(async () => {
        store.invalidateWorkspace('/work', { interactive: true });
        await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
      });
    }
    expect(store.hasLiveSessions('/work')).toBe(true);
  });

  // 【補足】ユーザーによる明示的リフレッシュ（refreshWorkspace）は live-state のエラーバックオフを
  // 迂回して即座にリクエストすることを確認する。1 回目は失敗、2 回目は成功して一覧も再取得される。
  it('lets an explicit refresh bypass live-state error backoff', async () => {
    await renderProbe();
    getLiveState.mockRejectedValueOnce(new Error('offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLiveState).toHaveBeenCalledTimes(3);
    expect(listSessions).toHaveBeenCalledTimes(1);

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】ストア内部の通常の再読み込み（store.refresh）は対話的ではないので、
  // live-state のエラーバックオフ中はリクエストを出さないことを確認する。
  it('keeps internal fresh loads behind live-state error backoff', async () => {
    getLiveState.mockRejectedValueOnce(new Error('offline'));
    await renderProbe();
    const liveRequests = getLiveState.mock.calls.length;
    const catalogRequests = listSessions.mock.calls.length;

    act(() => {
      void getSessionCatalogStore(client)
        .refresh(query)
        .catch(() => undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(liveRequests);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  // 【補足】live-state リクエストの実行中に明示的リフレッシュが来た場合、その要求は捨てられず、
  // 実行中のリクエストが（失敗で）終わった直後に改めて実行されることを確認する。
  it('preserves an explicit refresh while a live-state request is in flight', async () => {
    await renderProbe();
    let rejectInFlight!: (error: Error) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((_resolve, reject) => {
          rejectInFlight = reject;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      rejectInFlight(new Error('offline'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】一覧取得（reconcile）が失敗した後のバックオフも、明示的リフレッシュなら迂回できることを確認する。
  it('lets an explicit refresh bypass reconciliation error backoff', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listSessions).toHaveBeenCalledTimes(2);

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getLiveState).toHaveBeenCalledTimes(5);
    expect(listSessions).toHaveBeenCalledTimes(3);
  });

  // 【補足】reconcile のエラーバックオフ中は、ストア内部の通常の再読み込みでは一覧を取得しないことを確認する。
  it('keeps internal fresh loads behind reconciliation error backoff', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));

    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const catalogRequests = listSessions.mock.calls.length;

    act(() => {
      void getSessionCatalogStore(client)
        .refresh(query)
        .catch(() => undefined);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests);
  });

  // 【補足】reconcile バックオフ中に live-state リクエストが実行中のとき、明示的リフレッシュが届いても
  // 失われず、応答後にバックオフを迂回して一覧を 1 回取得することを確認する。
  it('preserves an explicit refresh during an in-flight live request', async () => {
    await renderProbe();
    listSessions.mockRejectedValueOnce(new Error('catalog offline'));
    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const catalogRequests = listSessions.mock.calls.length;

    let resolveInFlight!: (value: DaemonWorkspaceSessionLiveState) => void;
    getLiveState.mockImplementationOnce(
      () =>
        new Promise<DaemonWorkspaceSessionLiveState>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    act(() => controller.refreshWorkspace('/work'));
    await act(async () => {
      resolveInFlight(liveState(1));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSessions).toHaveBeenCalledTimes(catalogRequests + 1);
  });

  // 【補足】reconcile（グループ取得）が失敗してバックオフしている間も、
  // 揮発的な状態（hasActivePrompt 等）の live-state ポーリングは続けることを確認する。
  // グループとセッション一覧は独立した失敗単位なので、グループ失敗でも一覧はコミットされる。
  it('keeps polling volatile state while catalog reconciliation is backed off', async () => {
    let revision = 1;
    let active = false;
    getLiveState.mockImplementation(async () => liveState(revision, active));
    listGroups
      .mockResolvedValueOnce({ groups: [], colorOptions: [] })
      .mockRejectedValue(new Error('groups unavailable'));
    await renderProbe(true);
    revision = 2;
    active = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    const catalogRequestsAfterFailure = listSessions.mock.calls.length;
    expect(listGroups).toHaveBeenCalledTimes(2);
    const liveRequestsAfterFailure = getLiveState.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });

    expect(getLiveState.mock.calls.length).toBeGreaterThan(
      liveRequestsAfterFailure,
    );
    expect(listGroups).toHaveBeenCalledTimes(2);
    expect(listSessions).toHaveBeenCalledTimes(catalogRequestsAfterFailure);
    expect(container.textContent).toBe('true:true:no-group');
  });

  // 【補足】live-state が最初から使えないときは一覧の直接取得（フォールバック）を行うが、
  // そのフォールバック自体が失敗した場合は「試行済み」にせず、次の失敗サイクルで再試行することを確認する。
  it('retries the initial catalog fallback until it commits', async () => {
    getLiveState.mockRejectedValue(new Error('live down'));
    listSessions.mockRejectedValueOnce(new Error('catalog blip'));
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('undefined:undefined:no-group');

    // The failed fallback must not consume the one-shot latch: the next
    // live-state failure cycle retries it and the catalog renders.
    //
    // 日本語
    // 失敗したフォールバックで 1 回限りのラッチ（latch）を消費してはならない。
    // 次の live-state 失敗サイクルで再試行され、一覧が描画される。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_ERROR_RETRY_MS + SESSION_LIVE_STATE_POLL_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('false:undefined:no-group');
  });

  // 【補足】作成・リネーム・プロンプト受理の不確定などライフサイクル由来の無効化が続いても、
  // reconcile はクールダウン 1 ウィンドウにつき 1 回に抑えられることを確認する。
  it('rate-limits sustained lifecycle invalidations to one reconcile per window', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const initialCatalogRequests = listSessions.mock.calls.length;

    // A single local change still reconciles immediately.
    // 単発のローカル変更は今までどおり即座に reconcile する。
    act(() => controller.sessionCreated('/work', 'session-b'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    // Sustained invalidations inside the cooldown window coalesce instead
    // of one full catalog rescan per event.
    //
    // 日本語
    // クールダウン中に続く無効化はイベントごとに全件再スキャンするのではなく、1 回にまとめられる。
    act(() => {
      controller.sessionCreated('/work', 'session-c');
      controller.renamed('/work', 'session-b', 'Renamed');
      controller.promptAdmissionUncertain('/work');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs * 3);
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(initialCatalogRequests + 2);
  });

  // 【補足】revision が同じでも generation（デーモン再起動などで変わる世代 ID）が変われば
  // 別のカタログとみなして reconcile することを確認する。
  it('reconciles when the catalog generation changes at the same revision', async () => {
    await renderProbe();
    expect(listSessions).toHaveBeenCalledTimes(1);

    getLiveState.mockImplementation(async () => ({
      ...liveState(1),
      catalogVersion: { generation: 'generation-b', revision: 1 },
    }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_LIVE_STATE_RECONCILE_COOLDOWN_MS,
      );
    });
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  // 【補足】タブが非表示（document.hidden）の間はポーリングを止め、
  // visibilitychange で表示に戻った瞬間にすぐポーリングすることを確認する。バックグラウンドタブの無駄な通信を防ぐ。
  it('pauses polling while hidden and polls immediately on visibility return', async () => {
    await renderProbe();
    const liveCallsAfterMount = getLiveState.mock.calls.length;

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });
    expect(getLiveState).toHaveBeenCalledTimes(liveCallsAfterMount);

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLiveState.mock.calls.length).toBeGreaterThan(liveCallsAfterMount);
  });

  // 【補足】ターン開始（promptAdmitted）の楽観的更新（optimistic patch）は、
  // live モードでも次のポーリングを待たずに同期的に表示へ反映されることを確認する。
  it('applies the promptAdmitted optimistic patch immediately in live mode', async () => {
    await renderProbe();
    expect(container.textContent).toBe('false:false:no-group');

    // The optimistic patch must apply synchronously — the sidebar's active
    // indicator cannot wait for the next live-state poll.
    //
    // 日本語
    // 楽観的パッチは同期的に適用されなければならない。サイドバーの実行中表示は次のポーリングを待てない。
    act(() => controller.promptAdmitted('/work', 'session-a'));
    expect(container.textContent).toBe('true:false:no-group');
  });

  // 【補足】一覧取得のたびに版数が上がってコミットが拒否され続けても、
  // ポーリング毎に全件 reconcile を繰り返す（hot-loop）ことにならないことを確認する。
  it('does not hot-loop when a staged commit is persistently refused', async () => {
    const pollIntervalMs = 2_000;
    await renderProbe(false, undefined, pollIntervalMs);
    const initialCatalogRequests = listSessions.mock.calls.length;

    // Every staged fetch bumps the revision mid-flight, so every commit
    // misses its fence. The give-up path must clear the request flags —
    // otherwise an interactive refresh spins a full reconcile every tick.
    //
    // 日本語
    // 毎回の一覧取得の最中に版数が上がるので、コミットは毎回フェンス（版数チェック）に外れる。
    // 諦める経路で要求フラグをクリアしなければならない。そうしないと対話的リフレッシュが毎 tick 全件 reconcile を回し続ける。
    listSessions.mockImplementation(async () => {
      controller.invalidateWorkspace('/work');
      return sessionPage();
    });
    act(() => controller.refreshQueries([query]));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const callsAfterGiveUp = listSessions.mock.calls.length;
    expect(callsAfterGiveUp).toBeGreaterThan(initialCatalogRequests);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(pollIntervalMs * 4);
    });
    // One invalidation-gated retry per cooldown window at most — without
    // the fix every 2s tick re-runs two catalog fetches.
    //
    // 日本語
    // 多くてもクールダウン 1 ウィンドウにつき無効化起因の再試行 1 回。修正前は 2 秒の tick ごとに一覧取得が 2 回走っていた。
    expect(listSessions.mock.calls.length).toBeLessThanOrEqual(
      callsAfterGiveUp + 2,
    );
  });

  // 【補足】enabled=false のときは一切ポーリングも一覧取得もしないことを確認する。
  it('stays inert when disabled', async () => {
    function DisabledProbe() {
      useWorkspaceSessionLiveState(client, {
        enabled: false,
        workspaceCwds: ['/work'],
        groupWorkspaceCwds: [],
      });
      return null;
    }
    await act(async () => {
      root.render(<DisabledProbe />);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS * 3);
    });
    expect(getLiveState).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
  });
});
