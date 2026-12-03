// 【補足】このファイルの役割: セッション一覧キャッシュ（session-catalog-store.ts の
// SessionCatalogStore。デーモンクライアントごとに 1 つ）を React コンポーネントから使うためのフック群。
// - useSessionCatalogQuery / useSessionCatalogQueries: 一覧ページの購読（useSyncExternalStore 使用）
// - useSessionActivePromptState / useDaemonSessionActivityBridge: あるセッションが今ターン実行中かを
//   ライブ状態から判定し、DaemonSessionProvider（daemon-react-sdk）へ伝える橋渡し
// - useSessionCatalogController: 作成・名前変更・ターン完了などの操作時にキャッシュを更新/無効化する操作群
// - useWebShellSessions: サイドバー等が使う、一覧 + 削除/アーカイブ等の操作をまとめた高水準フック
// 主な利用者: components/sidebar/WebShellSidebar.tsx、hooks/useScopedSessions.ts、App.tsx、ChatPane.tsx。
import { useDaemonAvailability } from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  useActions,
  useSessions,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonClient,
  DaemonBackgroundTurn,
  DaemonSessionArchiveState,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogQueryKey,
  getSessionCatalogStore,
  type SessionCatalogQuery,
  type SessionCatalogSnapshot,
} from './session-catalog-store';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

// 【補足】空配列を定数で共有するのは、毎回 [] を作ると参照が変わり、useSyncExternalStore が
// 「スナップショットが変わった」と判断して無限再描画になるのを防ぐため。
const EMPTY_SNAPSHOTS: readonly SessionCatalogSnapshot[] = [];
const EMPTY_QUERIES: readonly SessionCatalogQuery[] = [];

// 【補足】購読オプション。
// - autoLoad: 購読開始時に未取得なら自動で読み込むか
// - enabled: false なら購読しない（空スナップショットを返す）
// - maxAgeMs: キャッシュがこれより古ければ再取得する
// - pollIntervalMs: 指定すると定期的に再取得する
interface SessionCatalogHookOptions {
  autoLoad?: boolean;
  enabled?: boolean;
  maxAgeMs?: number;
  pollIntervalMs?: number;
}

// 【補足】複数クエリ版。pollQueries で「どのクエリだけ定期ポーリングするか」を選べる。
interface SessionCatalogQueriesOptions extends SessionCatalogHookOptions {
  pollQueries?: (query: SessionCatalogQuery, index: number) => boolean;
}

// 【補足】useWebShellSessions のオプション。並び順・ページサイズ・カーソル（続きの取得位置）・
// アーカイブ状態・グループ・作成元（sourceType/sourceId）・親セッション・ライブのみ、などの絞り込み条件。
export interface WebShellSessionsOptions extends SessionCatalogHookOptions {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  pageSize?: number;
  cursor?: string;
  archiveState?: DaemonSessionArchiveState;
  view?: 'organized';
  group?: string;
  sourceType?: string;
  sourceId?: string;
  parentSessionId?: string;
  liveOnly?: boolean;
}

// 【補足】1 つのクエリ（ワークスペース + 一覧条件）の一覧ページを購読するフック。
// 戻り値はスナップショット（loading/error/stale/page 等）に、sessions・nextCursor 等の便利な
// 派生値と reload（再取得）関数を加えたもの。
// useSyncExternalStore は React 18 の「外部ストアを安全に購読する」ための標準フックで、
// subscribe（変更通知の登録）と getSnapshot（現在値の取得）を渡すと、値が変わったときだけ再描画される。
// getSnapshot は値が変わらない限り同じ参照を返す必要がある（ストア側がキャッシュしている）。
export function useSessionCatalogQuery(
  client: DaemonClient,
  query: SessionCatalogQuery | undefined,
  options: SessionCatalogHookOptions = {},
) {
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
  } = options;
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  // 【補足】呼び出し側が毎回新しい query オブジェクトを作っても、内容（キー文字列）が同じなら
  // 最初の参照を使い続ける。参照が変わると subscribe が作り直され、購読解除→再購読が毎描画起きるため。
  const queryKey = query ? getSessionCatalogQueryKey(query) : undefined;
  const stableQueryRef = useRef<{
    key?: string;
    query?: SessionCatalogQuery;
  }>({});
  if (stableQueryRef.current.key !== queryKey) {
    stableQueryRef.current = { key: queryKey, query };
  }
  const stableQuery = stableQueryRef.current.query;

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || !stableQuery) return () => undefined;
      return store.subscribe(stableQuery, listener, {
        autoLoad,
        ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      });
    },
    [autoLoad, enabled, maxAgeMs, pollIntervalMs, stableQuery, store],
  );
  const getSnapshot = useCallback(
    () =>
      enabled && stableQuery
        ? store.getSnapshot(stableQuery)
        : store.getEmptySnapshot(),
    [enabled, stableQuery, store],
  );
  const getServerSnapshot = useCallback(
    () => store.getEmptySnapshot(),
    [store],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
  const reload = useCallback(
    (options: { interactive?: boolean } = {}) => {
      if (!enabled || !stableQuery) return Promise.resolve(undefined);
      return store.refresh(stableQuery, options);
    },
    [enabled, stableQuery, store],
  );

  return {
    ...snapshot,
    sessions: snapshot.page?.sessions ?? [],
    nextCursor: snapshot.page?.nextCursor,
    liveMergeFailed: snapshot.page?.liveMergeFailed === true,
    truncated: snapshot.page?.truncated === true,
    reload,
  };
}

// 【補足】複数クエリをまとめて購読し、スナップショットの配列を返す。各要素が前回と同じ参照なら
// 前回の配列そのものを返す（cachedSnapshots）。useSyncExternalStore は getSnapshot の戻り値を
// 参照比較するので、毎回新しい配列を返すと無限再描画になってしまうため。
export function useSessionCatalogQueries(
  client: DaemonClient,
  queries: readonly SessionCatalogQuery[],
  options: SessionCatalogQueriesOptions = {},
): readonly SessionCatalogSnapshot[] {
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
    pollQueries,
  } = options;
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const queriesKey = queries.map(getSessionCatalogQueryKey).join('\n');
  const stableQueriesRef = useRef<{
    key?: string;
    queries: readonly SessionCatalogQuery[];
  }>({ queries: EMPTY_QUERIES });
  if (stableQueriesRef.current.key !== queriesKey) {
    stableQueriesRef.current = { key: queriesKey, queries: [...queries] };
  }
  const stableQueries = stableQueriesRef.current.queries;
  const pollQueriesRef = useRef(pollQueries);
  pollQueriesRef.current = pollQueries;
  const cachedSnapshots = useRef<readonly SessionCatalogSnapshot[]>([]);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return () => undefined;
      const unsubscribes = stableQueries.map((query, index) =>
        store.subscribe(query, listener, {
          autoLoad,
          ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
          ...(pollIntervalMs !== undefined &&
          (pollQueriesRef.current?.(query, index) ?? true)
            ? { pollIntervalMs }
            : {}),
        }),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [autoLoad, enabled, maxAgeMs, pollIntervalMs, stableQueries, store],
  );
  const getSnapshot = useCallback(() => {
    if (!enabled || stableQueries.length === 0) {
      cachedSnapshots.current = EMPTY_SNAPSHOTS;
      return cachedSnapshots.current;
    }
    const next = stableQueries.map((query) => store.getSnapshot(query));
    const current = cachedSnapshots.current;
    if (
      current.length === next.length &&
      current.every((snapshot, index) => snapshot === next[index])
    ) {
      return current;
    }
    cachedSnapshots.current = next;
    return next;
  }, [enabled, stableQueries, store]);

  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOTS);
}

/**
 * Whether the daemon reports a prompt in flight for `sessionId`, together with
 * whether that answer is allowed to *settle* a running turn.
 *
 * Only a live-state response observed after this session became the target is
 * `authoritative`. A cached response can still light the indicator, but cannot
 * settle a newer `/load` snapshot. The catalog-page fallback cannot settle
 * either: the page is bounded, so a running session may simply have fallen off
 * a fresher first page (#9487).
 *
 * 日本語
 * `sessionId` について、デーモンがプロンプト実行中（in flight）と報告しているかどうかを、
 * その答えが実行中ターンを「確定（settle）」させてよいかどうかと合わせて返す。
 *
 * このセッションが対象になった「後に」観測されたライブ状態の応答だけが `authoritative`（確定に使える）。
 * キャッシュ済みの応答でも実行中インジケーターを点けることはできるが、より新しい `/load` スナップショットを
 * 確定させることはできない。一覧ページによるフォールバックも確定には使えない。ページは件数が限られて
 * いるので、実行中のセッションがより新しい 1 ページ目から単にこぼれ落ちただけかもしれないからである（#9487）。
 *
 * 【補足】「確定」とは、UI が「ターンは終わった」と判断して実行中表示を消すこと。誤って確定すると、
 * 長い無言のツール呼び出し中なのに完了扱いになってしまう。判定の優先順:
 * 1. ワークスペース/セッション未指定 → 非実行中・非確定
 * 2. ライブ状態がこのワークスペースを網羅している → その値（対象化後の新しい応答なら確定可）
 * 3. ライブ状態 API が無いデーモン → 一覧ページの行の値（常に確定不可）
 */
export function useSessionActivePromptState(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): {
  hasActivePrompt: boolean;
  activeWorkState: DaemonSessionSummary['activeWorkState'];
  backgroundTurn?: DaemonBackgroundTurn;
  authoritative: boolean;
  observationRevision: number | undefined;
  requestStartedAt?: number;
} {
  const available = useDaemonAvailability() === 'available';
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const subscribeLiveSessionObservations = useCallback(
    (listener: () => void) =>
      workspaceCwd
        ? store.subscribeLiveSessionObservations(workspaceCwd, listener)
        : () => undefined,
    [store, workspaceCwd],
  );
  // Track the session's own live flag, not just whether the workspace has any
  // live-state coverage: a coverage boolean stays `true` across polls, so
  // `useSyncExternalStore` would bail out of re-rendering on the one change
  // that matters — this session's prompt starting or finishing — and the
  // reader would keep serving whatever it last happened to render (#9487).
  // `undefined` distinguishes "no live-state response covers this workspace"
  // from "covered, and this session has no prompt in flight".
  //
  // 日本語
  // ワークスペースにライブ状態の網羅があるかどうかだけでなく、このセッション自身のライブフラグを追跡する。
  // 網羅の有無を表す真偽値はポーリングをまたいで `true` のままなので、`useSyncExternalStore` は
  // 肝心の変化（このセッションのプロンプトの開始や終了）で再描画を省略してしまい、読み手は最後にたまたま
  // 描画した値を返し続けることになる（#9487）。`undefined` は「このワークスペースを網羅するライブ状態の
  // 応答が無い」を意味し、「網羅されていて、このセッションには実行中のプロンプトが無い」と区別する。
  // 【補足】そのため購読する値は「リビジョン番号」（ライブ状態が変わるたびに増える）にしている。
  const getLiveSessionRevision = useCallback(
    () =>
      workspaceCwd ? store.getLiveSessionRevision(workspaceCwd) : undefined,
    [store, workspaceCwd],
  );
  const liveSessionRevision = useSyncExternalStore(
    subscribeLiveSessionObservations,
    getLiveSessionRevision,
    () => undefined,
  );
  const liveSession =
    liveSessionRevision !== undefined && sessionId !== undefined
      ? store.getLiveSession(workspaceCwd!, sessionId)
      : undefined;
  const liveActivePrompt =
    liveSessionRevision === undefined
      ? undefined
      : liveSession?.hasActivePrompt === true;
  const liveActiveWorkState = liveSession?.activeWorkState;
  const hasLiveSessions = liveActivePrompt !== undefined;
  // 【補足】対象（ワークスペース/セッション）が変わった瞬間のリビジョンを基準値として記録する。
  // その後リビジョンが基準値から変わった＝対象化後に新しい応答が届いた、と判断できる。
  const authorityBaselineRef = useRef<
    | {
        workspaceCwd: string | undefined;
        sessionId: string | undefined;
        revision: number | undefined;
      }
    | undefined
  >(undefined);
  if (
    !authorityBaselineRef.current ||
    authorityBaselineRef.current.workspaceCwd !== workspaceCwd ||
    authorityBaselineRef.current.sessionId !== sessionId
  ) {
    authorityBaselineRef.current = {
      workspaceCwd,
      sessionId,
      revision: liveSessionRevision,
    };
  }
  const liveAnswerIsFreshForTarget =
    available &&
    liveSessionRevision !== undefined &&
    liveSessionRevision !== authorityBaselineRef.current.revision;
  // The live-state response is authoritative and independent of catalog
  // paging. Arm the full-catalog fallback only when nothing tracks live-state
  // for this workspace — i.e. the daemon lacks workspace_session_live_state.
  // Evaluating in an effect (after mount) lets the sidebar's live-state
  // retain win first; deciding at render time would fire one redundant
  // full-catalog fetch on every page load before the first live-state
  // response arrives, breaking the "no catalog polling" smoke contract.
  //
  // 日本語
  // ライブ状態の応答は確定に使えて、一覧のページングとは無関係。一覧全体によるフォールバックを有効に
  // するのは、このワークスペースのライブ状態を誰も追跡していないとき、つまりデーモンが
  // workspace_session_live_state を持たないときだけ。判定を（マウント後の）effect 内で行うことで、
  // サイドバーによるライブ状態の参照登録（retain）が先に効くようにする。描画時に判定すると、
  // 最初のライブ状態応答が届く前にページ読み込みのたびに無駄な一覧全体取得が 1 回走り、
  // 「一覧をポーリングしない」というスモークテストの約束を破ってしまう。
  const [catalogFallbackArmed, setCatalogFallbackArmed] = useState(false);
  useEffect(() => {
    setCatalogFallbackArmed(
      Boolean(
        workspaceCwd &&
          !hasLiveSessions &&
          !store.isWorkspaceLiveStateEnabled(workspaceCwd),
      ),
    );
  }, [store, workspaceCwd, hasLiveSessions]);
  const catalogQuery = useMemo<SessionCatalogQuery | undefined>(() => {
    if (!catalogFallbackArmed || hasLiveSessions || !workspaceCwd) {
      return undefined;
    }
    return { routeKind: 'qualified', workspaceCwd, options: {} };
  }, [catalogFallbackArmed, hasLiveSessions, workspaceCwd]);
  // autoLoad keeps the fallback page loading (and the store's error-retry
  // timer armed) for observer panes that never trigger an invalidation.
  // （autoLoad により、無効化を一度も起こさない観察用ペインでもフォールバックのページを読み込み続け、
  // ストアのエラー時再試行タイマーも有効なままにする）
  const { sessions, page } = useSessionCatalogQuery(client, catalogQuery, {
    autoLoad: true,
  });
  if (!workspaceCwd || !sessionId) {
    return {
      hasActivePrompt: false,
      activeWorkState: undefined,
      authoritative: false,
      observationRevision: undefined,
    };
  }
  if (liveActivePrompt !== undefined) {
    return {
      hasActivePrompt: liveActivePrompt,
      activeWorkState: liveActiveWorkState,
      backgroundTurn: store.getLiveSession(workspaceCwd, sessionId)
        ?.backgroundTurn,
      authoritative: liveAnswerIsFreshForTarget,
      observationRevision: liveSessionRevision,
      requestStartedAt: store.getLiveSessionRequestStartedAt(workspaceCwd),
    };
  }
  const row = page
    ? sessions.find((session) => session.sessionId === sessionId)
    : undefined;
  return {
    hasActivePrompt: row?.hasActivePrompt === true,
    activeWorkState: row?.activeWorkState,
    backgroundTurn: row?.backgroundTurn,
    // Never settle-grade, whether or not the row is on the page. A row that
    // drops off a bounded page between refetches is indistinguishable from one
    // whose turn ended, and treating that as "the turn ended" is exactly the
    // bug this signal exists to prevent.
    // （行がページにあってもなくても、決して確定に使える等級にはしない。再取得の合間に件数制限付きの
    // ページからこぼれた行は、ターンが終わった行と区別がつかず、それを「ターン終了」と扱うことこそ、
    // このシグナルが防ぐために存在するバグである）
    authoritative: false,
    observationRevision: undefined,
  };
}

/**
 * Read the daemon's live prompt state for the surrounding
 * `DaemonSessionProvider`'s session, and publish it back into that provider.
 *
 * Every view that owns a provider needs its own bridge: a split pane and a
 * side task each mount one (via ChatPane), and each is an observer of a turn
 * it did not submit — the case where the event stream alone cannot tell a long
 * silent tool call from a finished turn (#9487). Before authority is available,
 * `undefined` leaves the existing heuristics alone; losing known activity
 * reconciles the provider against a fresh session snapshot.
 *
 * Returns both live facts for callers that need them; the boolean wrapper
 * below preserves the existing prompt-only API.
 *
 * 日本語
 * 外側の `DaemonSessionProvider` のセッションについてデーモンのライブなプロンプト状態を読み、
 * それをそのプロバイダーへ書き戻す（publish する）。
 *
 * プロバイダーを持つビューはそれぞれ自分の橋渡しが必要。分割ペインとサイドタスクは（ChatPane 経由で）
 * それぞれ 1 つずつマウントし、どちらも自分が送信していないターンの観察者である。これは、イベントストリーム
 * だけでは「長く無言のツール呼び出し」と「終わったターン」を区別できないケースである（#9487）。
 * 確定に使える情報が得られるまでは、`undefined` を渡して既存のヒューリスティックをそのままにする。
 * 既知の実行中状態が失われたときは、プロバイダーを新しいセッションスナップショットと照合させる。
 *
 * 呼び出し側が必要とする場合のためにライブな事実を両方返す。下の真偽値ラッパーは
 * 既存のプロンプトのみの API を維持する。
 * 【補足】呼び出し元: App.tsx（メインビュー）。真偽値版 useDaemonActivePromptBridge は
 * components/ChatPane.tsx から呼ばれる。
 */
export function useDaemonSessionActivityBridge(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): {
  hasActivePrompt: boolean;
  activeWorkState: DaemonSessionSummary['activeWorkState'];
} {
  const {
    hasActivePrompt,
    activeWorkState,
    authoritative,
    observationRevision,
    backgroundTurn,
    requestStartedAt,
  } = useSessionActivePromptState(client, workspaceCwd, sessionId);
  // Idempotent, so the main view and its ChatPane sharing one provider both
  // publishing the same value is harmless; a split pane, which renders a
  // ChatPane without an App around it, needs its own.
  // （冪等なので、1 つのプロバイダーを共有するメインビューとその ChatPane の両方が同じ値を publish しても
  // 害はない。App に囲まれずに ChatPane を描画する分割ペインには、自前の橋渡しが必要）
  const { setDaemonActivePrompt } = useActions();
  // Publish only what may settle a turn. On the catalog-fallback path this is
  // always `undefined`, so the provider never sees a `true` there and no
  // fallback refetch can produce the `true -> undefined` transition that
  // reconciles. A genuine loss of live-state coverage still does.
  // （ターンを確定させてよい値だけを publish する。一覧フォールバック経路ではこれは常に `undefined` なので、
  // プロバイダーはそこで `true` を見ることがなく、フォールバックの再取得が照合を引き起こす
  // `true -> undefined` の遷移を生むこともない。ライブ状態の網羅が本当に失われた場合は、依然としてその遷移が起きる）
  const daemonActivePrompt = authoritative ? hasActivePrompt : undefined;
  useEffect(() => {
    // A retained snapshot from before this session became the target may still
    // render its status, but publishing it would let old `false` consume a
    // newer `/load` snapshot. Leave the provider's current owner-scoped value
    // untouched until a fresh response arrives. No revision means coverage was
    // actually lost, so `undefined` must still be published.
    // （このセッションが対象になる前から保持していたスナップショットは、状態表示に使うことはあっても、
    // publish すると古い `false` がより新しい `/load` スナップショットを打ち消してしまう。新しい応答が
    // 届くまで、プロバイダーの現在の（所有者スコープ付きの）値には触れない。リビジョンが無いのは網羅が
    // 本当に失われたことを意味するので、その場合は `undefined` を publish しなければならない）
    if (!authoritative && observationRevision !== undefined) return;
    setDaemonActivePrompt(
      daemonActivePrompt,
      { workspaceCwd, sessionId },
      backgroundTurn,
      requestStartedAt,
    );
  }, [
    authoritative,
    backgroundTurn,
    daemonActivePrompt,
    observationRevision,
    requestStartedAt,
    sessionId,
    setDaemonActivePrompt,
    workspaceCwd,
  ]);
  return { hasActivePrompt, activeWorkState };
}

export function useDaemonActivePromptBridge(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): boolean {
  return useDaemonSessionActivityBridge(client, workspaceCwd, sessionId)
    .hasActivePrompt;
}

// 【補足】値は使わず「定期ポーリングだけ」を有効にするフック（pollIntervalMs が undefined なら無効）。
// WebShellSidebar.tsx が、表示とは別に一覧を新鮮に保つために使う。
export function useSessionCatalogPolling(
  client: DaemonClient,
  query: SessionCatalogQuery | undefined,
  pollIntervalMs: number | undefined,
): void {
  useSessionCatalogQuery(client, query, {
    enabled: pollIntervalMs !== undefined,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
}

// 【補足】ユーザー操作やイベントに応じて一覧キャッシュを更新する操作群を返す。
// 基本方針: ライブ状態ポーリングが有効なワークスペース（isWorkspaceLiveStateEnabled）では
// そのループに任せ、無効なワークスペースでは invalidate + scheduleWorkspaceRefresh で一覧を取り直す。
// - promptAdmitted: 送信受理時に楽観的更新（optimistic update）で「実行中」にする
// - turnCompleted: ターン完了。ライブ状態ありなら活動記録だけ残し、無ければ「非実行中」に戻して再取得
// - renamed / setPendingSessionTitle: 名前変更の確定 / 確定前の仮タイトル
// update() は操作中の例外を握りつぶして警告に留める（キャッシュ更新の失敗で UI 操作を壊さないため）。
export function useSessionCatalogController(client: DaemonClient) {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  return useMemo(() => {
    const update = (operation: () => void): void => {
      try {
        operation();
      } catch (error) {
        console.warn('[session-catalog] failed to update catalog:', error);
      }
    };
    return {
      refreshQueries(queries: readonly SessionCatalogQuery[]) {
        for (const query of queries) {
          void store.loadOnce(query, { fresh: true }).catch((error) => {
            if (isDaemonUnavailableError(error)) return;
            console.warn('[session-catalog] failed to refresh catalog:', error);
          });
        }
      },
      invalidateWorkspace(workspaceCwd: string) {
        update(() => store.invalidateWorkspace(workspaceCwd));
      },
      refreshWorkspace(workspaceCwd: string) {
        update(() =>
          store.invalidateWorkspace(workspaceCwd, { interactive: true }),
        );
      },
      sessionCreated(workspaceCwd: string, _sessionId: string) {
        update(() => {
          store.invalidateWorkspace(workspaceCwd);
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
      promptAdmitted(workspaceCwd: string, sessionId: string) {
        update(() => {
          store.patchSession(workspaceCwd, sessionId, {
            hasActivePrompt: true,
          });
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
          store.invalidateWorkspace(workspaceCwd);
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
      promptAdmissionUncertain(workspaceCwd: string) {
        update(() => {
          store.invalidateWorkspace(workspaceCwd);
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
      renamed(workspaceCwd: string, sessionId: string, displayName: string) {
        update(() => {
          // A landed rename is authoritative; drop the provisional title so
          // the following stale snapshot cannot restore it over this name.
          // （確定した名前変更が正なので、仮タイトルを捨てる。後から届く古いスナップショットが
          // この名前の上に仮タイトルを復元できないようにするため）
          store.clearPendingSessionTitle(workspaceCwd, sessionId);
          store.patchSession(workspaceCwd, sessionId, { displayName });
          store.invalidateWorkspace(workspaceCwd);
        });
      },
      setPendingSessionTitle(
        workspaceCwd: string,
        sessionId: string,
        displayName: string,
      ) {
        update(() => {
          store.setPendingSessionTitle(workspaceCwd, sessionId, displayName);
        });
      },
      toggleSessionPinned(
        workspaceCwd: string,
        session: DaemonSessionSummary,
        toggle: { pinned: boolean; pinnedAt?: string },
      ) {
        update(() =>
          store.applySessionPinToggle(workspaceCwd, session, toggle),
        );
      },
      turnCompleted(workspaceCwd: string, sessionId: string) {
        update(() => {
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) {
            // The catalog revision doesn't advance on turn completion; record
            // the completion so the live-state loop can settle it from the
            // response's updatedAt watermark instead of a full catalog scan.
            // （一覧のリビジョンはターン完了では進まない。そこで完了を記録しておき、ライブ状態ループが
            // 一覧全体を走査する代わりに、応答の updatedAt を基準値（watermark）として確定できるようにする）
            store.recordSessionActivity(workspaceCwd, sessionId);
            return;
          }
          // Mirror promptAdmitted's optimistic patch: a failed clearing
          // refresh must not pin hasActivePrompt true forever (#9487).
          // （promptAdmitted の楽観的パッチと対になる処理。解除のための再取得が失敗しても、
          // hasActivePrompt が永遠に true のまま固定されてはならない（#9487））
          store.patchSession(workspaceCwd, sessionId, {
            hasActivePrompt: false,
          });
          store.invalidateWorkspace(workspaceCwd);
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
    };
  }, [store]);
}

// 【補足】現在のワークスペース（useWorkspace()）のセッション一覧と操作をまとめて返す高水準フック。
// - 一覧は SessionCatalogStore 経由（routeKind: 'legacy' のクエリ）で取得する
// - 読み込み・再開・新規作成・エクスポート等は daemon-react-sdk の useSessions（legacy）の機能を流用。
//   legacy 側は enabled: false で一覧取得はさせず、操作関数だけを使う
// - 削除/アーカイブ等は実行後、成否にかかわらず finally で一覧を無効化して取り直す
// - 削除時は Generated UI（MCP App）の所有者に、削除されたセッションのカード無効化を通知する
export function useWebShellSessions(options: WebShellSessionsOptions = {}) {
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
    sortBy,
    pageSize,
    cursor,
    archiveState,
    view,
    group,
    sourceType,
    sourceId,
    parentSessionId,
    liveOnly,
  } = options;
  const workspace = useWorkspace();
  const legacy = useSessions({
    autoLoad: false,
    enabled: false,
    pageSize,
    cursor,
    archiveState,
    view,
    group,
    sourceType,
  });
  const legacyReleaseSession = legacy.releaseSession;
  const controller = useSessionCatalogController(workspace.client);
  const workspaceCwd = workspace.workspaceCwd;
  const listOptions = useMemo<DaemonSessionListPageOptions>(
    () => ({
      ...(sortBy !== undefined ? { sortBy } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(archiveState !== undefined ? { archiveState } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(sourceType !== undefined ? { sourceType } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(liveOnly === true ? { liveOnly: true } : {}),
    }),
    [
      sortBy,
      archiveState,
      cursor,
      group,
      liveOnly,
      pageSize,
      parentSessionId,
      sourceId,
      sourceType,
      view,
    ],
  );
  const query = useMemo<SessionCatalogQuery | undefined>(
    () =>
      workspaceCwd
        ? {
            routeKind: 'legacy',
            workspaceCwd,
            options: listOptions,
          }
        : undefined,
    [listOptions, workspaceCwd],
  );
  const result = useSessionCatalogQuery(workspace.client, query, {
    autoLoad,
    enabled: enabled && Boolean(workspaceCwd),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  const reloadPage = result.reload;
  const reload = useCallback(
    async (reloadOptions: { interactive?: boolean } = {}) => {
      try {
        return (await reloadPage(reloadOptions))?.sessions;
      } catch {
        return undefined;
      }
    },
    [reloadPage],
  );
  const invalidate = useCallback(() => {
    if (workspaceCwd) controller.refreshWorkspace(workspaceCwd);
  }, [controller, workspaceCwd]);
  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const invalidateDeleted =
          generatedUiOwner?.captureSessionDeletion(workspaceCwd);
        const removed = await workspace.actions.deleteSession(sessionId);
        if (removed) invalidateDeleted?.([sessionId]);
        return removed;
      } finally {
        invalidate();
      }
    },
    [generatedUiOwner, invalidate, workspace.actions, workspaceCwd],
  );
  const deleteSessions = useCallback(
    async (sessionIds: string[]) => {
      try {
        const invalidateDeleted =
          generatedUiOwner?.captureSessionDeletion(workspaceCwd);
        const result = await workspace.actions.deleteSessions(sessionIds);
        invalidateDeleted?.([...result.removed, ...result.notFound]);
        return result;
      } finally {
        invalidate();
      }
    },
    [generatedUiOwner, invalidate, workspace.actions, workspaceCwd],
  );
  const archiveSession = useCallback(
    async (sessionId: string) => {
      try {
        return await workspace.actions.archiveSession(sessionId);
      } finally {
        invalidate();
      }
    },
    [invalidate, workspace.actions],
  );
  const unarchiveSession = useCallback(
    async (sessionId: string) => {
      try {
        return await workspace.actions.unarchiveSession(sessionId);
      } finally {
        invalidate();
      }
    },
    [invalidate, workspace.actions],
  );
  const releaseSession = useCallback(
    async (sessionId: string) => {
      try {
        if (!legacyReleaseSession) return;
        return await legacyReleaseSession(sessionId);
      } finally {
        invalidate();
      }
    },
    [invalidate, legacyReleaseSession],
  );
  const page = result.page;
  return {
    data: page ? page.sessions : undefined,
    sessions: result.sessions,
    loading: result.loading,
    error: result.error,
    // A retained page after a failed refresh (or a hidden-tab deferral) is
    // not a fresh answer from the daemon — readers that prune on absence must
    // treat it as "not in this page" rather than "gone".
    // （再取得の失敗後（または非表示タブでの先送り）に保持されているページは、デーモンからの新しい答えではない。
    // 「無いこと」を理由に項目を削除する読み手は、それを「消えた」ではなく「このページに無い」と扱わなければならない）
    stale: result.stale,
    reload,
    nextCursor: page?.nextCursor,
    liveMergeFailed: page?.liveMergeFailed === true,
    truncated: page?.truncated === true,
    loadSession: legacy.loadSession,
    resumeSession: legacy.resumeSession,
    newSession: legacy.newSession,
    releaseSession: legacyReleaseSession ? releaseSession : undefined,
    releaseSessionAction: legacyReleaseSession,
    deleteSession,
    deleteSessions,
    exportSession: legacy.exportSession,
    archiveSession,
    unarchiveSession,
    catalogQuery: query,
  };
}
