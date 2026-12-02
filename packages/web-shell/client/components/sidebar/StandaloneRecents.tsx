// 【補足】このファイルの役割: Web Shell サイドバーで「ワークスペースに属さない
// セッション（standalone session）」の一覧を表示・操作する React コンポーネント。
// - デーモン（daemon）の listStandaloneSessionsPage() をカーソル方式でページングして取得し、
//   開く / 名前変更 / HTML エクスポート / アーカイブ / アーカイブ解除 / 削除 を提供する。
// - 行の描画自体は呼び出し元が renderSession で渡す（描画ロジックの差し替え＝Render Props パターン）。
// - 呼び出し元: packages/web-shell/client/components/sidebar/WebShellSidebar.tsx から
//   archiveState="active"（通常一覧）と archiveState="archived"（アーカイブ画面）の 2 通りで使われる。
// - デーモンが STANDALONE_SESSIONS_CAPABILITY（'standalone_sessions_v1'）を宣言していなければ何も描画しない。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  SquarePenIcon,
} from 'lucide-react';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionArchiveState,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useStreamingState,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  getDaemonErrorCode,
  isSessionWriterBlockedCode,
} from '../../daemon/session/session-context';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import { Button } from '../ui/button';
import {
  compareArchivedSessions,
  matchesArchivedSearch,
  type ArchivedSessionSort,
} from './archived-session-sort';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import sidebarStyles from './WebShellSidebar.module.css';
import workspaceStyles from './WorkspaceSection.module.css';

// 【補足】Props の主な意味:
// - sortBy: サーバー（デーモン）側で並べ替えるキー。未指定ならデーモンの既定順。
// - clientSort: アーカイブ一覧のみ、取得済みデータをクライアント側で並べ替える方式。
// - archiveState: 'active'（通常）か 'archived'（アーカイブ済み）のどちらの一覧か。
// - refreshKey: 値が変わると再読み込みを要求する「再取得トリガー」用の数値。
// - renderSession: 1 行分の UI を返す関数。options に各操作のコールバックを渡す。
// - onStatusChange: 件数・読み込み中・エラーなどを親に通知する（親が見出しの件数表示などに使う）。
// TypeScript の `?:` はオプショナルプロパティ（Java でいう null 許容の任意引数に近い）。
interface StandaloneRecentsProps {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  clientSort?: ArchivedSessionSort;
  archiveState: DaemonSessionArchiveState;
  currentSessionId?: string;
  currentSessionReady?: boolean;
  refreshKey?: number;
  searchQuery?: string;
  hideWhenSearchEmpty?: boolean;
  groupCountLabel?: (count: number, hasMore: boolean) => string;
  onNewSession?: () => void;
  newSessionDisabled?: boolean;
  renderSession: (
    session: DaemonStandaloneSessionSummary,
    options: {
      active: boolean;
      busy: boolean;
      isArchived: boolean;
      onOpen: () => void;
      onRename: () => void;
      onExport: () => void;
      onArchive?: () => void;
      onUnarchive?: () => void;
      onDelete: () => void;
    },
  ) => ReactNode;
  onLoadSession: (
    sessionId: string,
    displayName?: string,
  ) => Promise<void> | void;
  onRenameSession?: (sessionId: string, displayName: string) => void;
  onMutated?: () => void;
  onStatusChange?: (status: {
    count: number;
    matchedCount?: number;
    hasMore?: boolean;
    loading: boolean;
    error: boolean;
  }) => void;
  onError: (error: unknown, fallback: string) => void;
  onNotice: (message: string) => void;
}

// 【補足】1 回のページ取得でデーモンに要求する件数。
const PAGE_SIZE = 50;
// 【補足】表示名。displayName が空ならセッション ID の先頭 8 文字で代用する。
function sessionLabel(session: DaemonStandaloneSessionSummary): string {
  return session.displayName?.trim() || session.sessionId.slice(0, 8);
}

// 【補足】親セッションを持つ子セッション（サブエージェント等で派生したもの）を除外し、
// トップレベルのセッションだけを一覧に出す。
function withoutChildren(
  sessions: readonly DaemonStandaloneSessionSummary[],
): DaemonStandaloneSessionSummary[] {
  return sessions.filter((session) => !session.parentSessionId);
}

// 【補足】既存一覧の末尾に新しいページを連結する。ページング中に並び順が動くと
// 同じ sessionId が別ページに再登場し得るため、既知 ID を Set で弾いて重複を防ぐ。
function appendUnique(
  current: readonly DaemonStandaloneSessionSummary[],
  incoming: readonly DaemonStandaloneSessionSummary[],
): DaemonStandaloneSessionSummary[] {
  const known = new Set(current.map((session) => session.sessionId));
  return [
    ...current,
    ...incoming.filter((session) => !known.has(session.sessionId)),
  ];
}

// 【補足】エクスポート結果（文字列）をブラウザでファイルとしてダウンロードさせる。
// 手順: 1) Blob を作り Object URL を発行 2) 一時的な <a download> を DOM に追加してクリック
// 3) 要素を削除 4) finally で Object URL を解放（メモリリーク防止）。
function downloadExport(result: {
  content: string;
  filename: string;
  mimeType: string;
}): void {
  const url = URL.createObjectURL(
    new Blob([result.content], { type: result.mimeType || 'text/html' }),
  );
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function StandaloneRecents({
  sortBy,
  clientSort,
  archiveState,
  currentSessionId,
  currentSessionReady = false,
  refreshKey,
  searchQuery = '',
  hideWhenSearchEmpty = false,
  groupCountLabel,
  onNewSession,
  newSessionDisabled = false,
  renderSession,
  onLoadSession,
  onRenameSession,
  onMutated,
  onStatusChange,
  onError,
  onNotice,
}: StandaloneRecentsProps) {
  // 【補足】daemon-react-sdk のフックから、ワークスペース（デーモンクライアントと機能一覧）、
  // 現在の接続状態、応答ストリーミング状態を取得する。
  const workspace = useWorkspace();
  const connection = useConnection();
  const streamingState = useStreamingState();
  // 【補足】useRef は再レンダーをまたいで値を保持する可変の箱（変更しても再描画されない）。
  // ここでは「世代番号（generation）」で古い非同期処理の結果を捨てるために使う:
  // 新しい load/open を始めるたびに番号を進め、await 後に番号が変わっていたら結果を無視する
  // （AbortController の代わりに、後勝ちで競合状態（race condition）を防ぐ仕組み）。
  const previousStreamingStateRef = useRef(streamingState);
  const loadGenerationRef = useRef(0);
  const loadedRef = useRef(false);
  const previousRefreshKeyRef = useRef(refreshKey);
  const busySessionIdRef = useRef<string | undefined>(undefined);
  const openGenerationRef = useRef(0);
  const openingSessionIdRef = useRef<string | undefined>(undefined);
  const { t } = useI18n();
  const [sessions, setSessions] = useState<DaemonStandaloneSessionSummary[]>(
    [],
  );
  // 【補足】useCallback 内から最新の sessions を参照するため、毎レンダーで ref に写す
  // （依存配列に sessions を入れずに済み、コールバックの再生成を避けられる）。
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // 【補足】次ページ取得用のカーソル。undefined なら続きのページは無い。
  const [cursor, setCursor] = useState<string>();
  // 【補足】グループの開閉状態は localStorage に保存される（workspaceExpansion.ts）。
  // active / archived で別キーにして独立に記憶する。
  const expansionId = `standalone:${archiveState}`;
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded(expansionId),
  );
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  // 【補足】active 一覧で実際に表示する行数。初期値はプレビュー件数（5 件）で、
  // 「さらに表示」で SIDEBAR_SESSION_EXPAND_STEP（10 件）ずつ増える。
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // 【補足】一覧取得エラー。cursor があれば「追加ページの取得失敗」で、再試行は loadMore()、
  // 無ければ一覧全体の取得失敗で、再試行は load(true) になる。
  const [loadError, setLoadError] = useState<{ cursor?: string }>();
  // 【補足】操作中（名前変更・削除など）のセッション ID。同時に 1 件しか操作させない。
  const [busySessionId, setBusySessionId] = useState<string>();
  // 【補足】セッション単位のエラー表示。kind='open' は開く処理の失敗、'action' は操作の失敗。
  // retry に同じ処理をやり直すクロージャを持たせ、再試行ボタンから呼ぶ。
  const [sessionError, setSessionError] = useState<{
    sessionId: string;
    kind: 'open' | 'action';
    messageKey: 'session.writerBlocked' | 'session.loadFailed';
    retry: () => void;
  }>();
  const [renameCandidate, setRenameCandidate] =
    useState<DaemonStandaloneSessionSummary>();
  const [renameValue, setRenameValue] = useState('');
  const [deleteCandidate, setDeleteCandidate] =
    useState<DaemonStandaloneSessionSummary>();
  // 【補足】デーモンがこの機能をサポートしているか。古いデーモンでは API が無いため、
  // 機能フラグ（capability）で判定して未対応なら何もしない。`?.` は途中が null/undefined なら
  // undefined を返すオプショナルチェーン。
  const supported =
    workspace.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) === true;

  // 【補足】一覧を先頭から読み直す。
  // preservePages=true の場合は「今読み込み済みの件数」に達するまで続きのページも取り直し、
  // ユーザーが「すべて表示」で広げた範囲を再読み込み後も維持する。
  // false（並び順変更時など）の場合は 1 ページ目だけ取得する。
  const load = useCallback(
    async (preservePages = false) => {
      if (!supported) return;
      const generation = loadGenerationRef.current + 1;
      loadGenerationRef.current = generation;
      setLoadingMore(false);
      setLoading(true);
      // A discarded page must not leave its cursor behind: it is bound to the
      // sort that produced it, and the daemon rejects it under another sort.
      // 捨てたページのカーソルを残してはならない。カーソルはそれを生成した並び順に
      // 紐づいており、別の並び順で使うとデーモンが拒否するため。
      if (!preservePages) setCursor(undefined);
      try {
        const targetCount = preservePages ? sessionsRef.current.length : 0;
        // 【補足】`...(cond ? { sortBy } : {})` はスプレッド構文で、sortBy 指定時だけ
        // プロパティを含める（undefined を明示的に送らないための書き方）。
        let page = await workspace.client.listStandaloneSessionsPage({
          archiveState,
          ...(sortBy !== undefined ? { sortBy } : {}),
          pageSize: PAGE_SIZE,
        });
        // 【補足】待っている間に新しい load が始まっていたら、この結果は古いので捨てる。
        if (loadGenerationRef.current !== generation) return;
        let loaded = withoutChildren(page.sessions);
        while (page.nextCursor && loaded.length < targetCount) {
          page = await workspace.client.listStandaloneSessionsPage({
            archiveState,
            ...(sortBy !== undefined ? { sortBy } : {}),
            cursor: page.nextCursor,
            pageSize: PAGE_SIZE,
          });
          if (loadGenerationRef.current !== generation) return;
          loaded = appendUnique(loaded, withoutChildren(page.sessions));
        }
        loadedRef.current = true;
        setSessions(loaded);
        setCursor(page.nextCursor);
        setLoadError(undefined);
      } catch (error) {
        if (loadGenerationRef.current !== generation) return;
        console.warn('[web-shell] standalone session list failed:', error);
        setLoadError({});
      } finally {
        if (loadGenerationRef.current === generation) setLoading(false);
      }
    },
    [archiveState, sortBy, supported, workspace.client],
  );

  // 【補足】現在のセッションが切り替わったら、前の「開く失敗」エラーは無意味なので消す。
  // また、自分が開こうとしていたもの以外へ切り替わった場合は開く処理の世代を進め、
  // 遅れて届いた失敗でエラー表示が出ないようにする。
  useEffect(() => {
    setSessionError((current) =>
      current?.kind === 'open' ? undefined : current,
    );
    if (openingSessionIdRef.current !== currentSessionId)
      ++openGenerationRef.current;
  }, [currentSessionId]);

  // 【補足】対象セッションの接続が完了（ready）したら、そのセッションの「開く失敗」表示を消す。
  useEffect(() => {
    if (currentSessionReady) {
      setSessionError((current) =>
        current?.kind === 'open' && current.sessionId === currentSessionId
          ? undefined
          : current,
      );
    }
  }, [currentSessionId, currentSessionReady]);

  // 【補足】読み込みの起動条件: 初回、refreshKey の変化、並び順の変化のいずれか。
  // 並び順が変わったときは古いカーソルが使えないため 1 ページ目から（preservePages=false）、
  // それ以外は読み込み済み範囲を保ったまま取り直す。
  const previousSortRef = useRef(sortBy);
  useEffect(() => {
    const refreshRequested = previousRefreshKeyRef.current !== refreshKey;
    previousRefreshKeyRef.current = refreshKey;
    const sortChanged = previousSortRef.current !== sortBy;
    previousSortRef.current = sortBy;
    if (sortChanged) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    if (!loadedRef.current || refreshRequested || sortChanged)
      void load(!sortChanged);
  }, [load, refreshKey, sortBy]);

  // 【補足】standalone セッションでの応答（ストリーミング）が終わって idle に戻ったら、
  // 更新日時や表示名が変わっている可能性があるので active 一覧を取り直す。
  useEffect(() => {
    const previous = previousStreamingStateRef.current;
    previousStreamingStateRef.current = streamingState;
    if (
      archiveState === 'active' &&
      connection.sessionContext?.kind === 'standalone' &&
      previous !== 'idle' &&
      streamingState === 'idle'
    ) {
      void load(true);
    }
  }, [archiveState, connection.sessionContext?.kind, load, streamingState]);

  // 【補足】検索語でのクライアント側フィルタと、アーカイブ一覧でのクライアント側並べ替え。
  // useMemo は依存値が変わらない限り計算結果を再利用する（毎レンダーの再計算を避ける）。
  // archived はタイトル以外も検索する matchesArchivedSearch、active は表示名と ID の部分一致。
  const query = searchQuery.trim().toLowerCase();
  const visibleSessions = useMemo(() => {
    const filtered = query
      ? sessions.filter((session) =>
          archiveState === 'archived'
            ? matchesArchivedSearch(session, query)
            : sessionLabel(session).toLowerCase().includes(query) ||
              session.sessionId.toLowerCase().includes(query),
        )
      : sessions;
    if (
      archiveState === 'archived' &&
      (clientSort === 'createdAt' || clientSort === 'alphabetical')
    ) {
      return [...filtered].sort((a, b) =>
        compareArchivedSessions(a, b, clientSort),
      );
    }
    return filtered;
  }, [archiveState, clientSort, query, sessions]);

  // 【補足】件数や状態が変わるたびに親へ通知する（WebShellSidebar が件数表示や空表示の判定に使う）。
  const hasMore = Boolean(cursor);
  useEffect(() => {
    onStatusChange?.({
      count: sessions.length,
      matchedCount: visibleSessions.length,
      hasMore,
      loading,
      error: !!loadError,
    });
  }, [
    hasMore,
    loadError,
    loading,
    onStatusChange,
    sessions.length,
    visibleSessions.length,
  ]);

  // 【補足】グループを折りたたんだら表示件数をプレビュー件数に戻す。
  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);

  // 【補足】現在のカーソルから次のページを 1 枚取得して末尾に追加する。
  // 世代番号は「進めずに読むだけ」なので、途中で load() が始まればこの結果は捨てられる。
  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || loading) return;
    const generation = loadGenerationRef.current;
    setLoadingMore(true);
    try {
      const page = await workspace.client.listStandaloneSessionsPage({
        archiveState,
        ...(sortBy !== undefined ? { sortBy } : {}),
        cursor,
        pageSize: PAGE_SIZE,
      });
      if (loadGenerationRef.current !== generation) return;
      const appended = withoutChildren(page.sessions);
      setSessions((current) => appendUnique(current, appended));
      // A fetched page must stay visible in full: reveal the already-loaded
      // catalog plus the appended page, rather than adding the page length to
      // a count that may still trail the catalog (e.g. the five-row preview).
      // Skip the reveal if the group collapsed while the page was in flight —
      // the collapse reset already returned it to the preview, and writing a
      // reveal here would re-expand it on the next open. The data is kept.
      //
      // 日本語
      // 取得したページは全件見えるようにする: 「表示件数 + ページ件数」ではなく、
      // 読み込み済みの一覧全体 + 追加ページ分を表示する（表示件数がまだ一覧より
      // 少ない場合、例えば 5 行プレビューのままの場合があるため）。
      // ページ取得中にグループが折りたたまれた場合は表示拡大をしない。折りたたみ時に
      // すでにプレビュー件数へ戻しており、ここで拡大すると次に開いたとき勝手に
      // 広がってしまうため。データ自体は保持する。
      if (expandedRef.current) {
        setVisibleCount(
          (count) =>
            Math.max(count, sessionsRef.current.length) + appended.length,
        );
      }
      setCursor(page.nextCursor);
      setLoadError(undefined);
    } catch (error) {
      if (loadGenerationRef.current === generation) {
        console.warn('[web-shell] standalone session page failed:', error);
        setLoadError({ cursor });
      }
    } finally {
      if (loadGenerationRef.current === generation) setLoadingMore(false);
    }
  }, [archiveState, sortBy, cursor, loading, loadingMore, workspace.client]);

  // 【補足】セッション操作の共通ラッパー。成功なら true、失敗/実行不可なら false を返す。
  // - 他の操作が進行中なら即 false（ref で同期的に判定し、二重クリックを防ぐ）。
  // - 失敗がライター排他（writer fence: 別プロセス/タブがセッションを書き込み中など）による
  //   ものなら、ダイアログを閉じて「再試行」付きのエラーを行に表示する。
  // - それ以外のエラーは onError で親（トースト通知など）に任せる。
  const run = useCallback(
    async (
      sessionId: string,
      action: () => Promise<void>,
    ): Promise<boolean> => {
      if (busySessionIdRef.current) return false;
      busySessionIdRef.current = sessionId;
      setBusySessionId(sessionId);
      setSessionError(undefined);
      try {
        await action();
        return true;
      } catch (error) {
        if (isSessionWriterBlockedCode(getDaemonErrorCode(error))) {
          console.warn(
            '[web-shell] standalone session action blocked by writer fence:',
            error,
          );
          setRenameCandidate((current) =>
            current?.sessionId === sessionId ? undefined : current,
          );
          setDeleteCandidate((current) =>
            current?.sessionId === sessionId ? undefined : current,
          );
          setSessionError({
            sessionId,
            kind: 'action',
            messageKey: 'session.writerBlocked',
            retry: () => {
              void run(sessionId, action);
            },
          });
        } else {
          onError(error, t('sidebar.standaloneActionFailed'));
        }
        return false;
      } finally {
        busySessionIdRef.current = undefined;
        setBusySessionId(undefined);
      }
    },
    [onError, t],
  );

  // 【補足】アーカイブ/解除/削除で現在の一覧から外れたセッションを取り除き、親に変更を通知する。
  const removeMutated = useCallback(
    (sessionId: string) => {
      setSessions((current) =>
        current.filter((entry) => entry.sessionId !== sessionId),
      );
      onMutated?.();
    },
    [onMutated],
  );

  // 【補足】アーカイブ API は一括操作で、結果は ID ごとに archived / alreadyArchived /
  // notFound / errors に振り分けられて返る。いずれかの「目的は達成済み」状態なら一覧から除き、
  // errors に入っていればその内容を body に付けた Error を投げ、run() のエラー処理に渡す。
  const archiveSession = useCallback(
    async (session: DaemonStandaloneSessionSummary) => {
      await run(session.sessionId, async () => {
        const result = await workspace.client.archiveStandaloneSessions([
          session.sessionId,
        ]);
        if (
          result.archived.includes(session.sessionId) ||
          result.alreadyArchived.includes(session.sessionId) ||
          result.notFound?.includes(session.sessionId)
        ) {
          removeMutated(session.sessionId);
          return;
        }
        const failure = result.errors.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        throw Object.assign(
          new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
          { body: failure },
        );
      });
    },
    [removeMutated, run, t, workspace.client],
  );

  // 【補足】アーカイブ解除。archiveSession と同じ判定方式（unarchived / alreadyActive / notFound）。
  const unarchiveSession = useCallback(
    async (session: DaemonStandaloneSessionSummary) => {
      await run(session.sessionId, async () => {
        const result = await workspace.client.unarchiveStandaloneSessions([
          session.sessionId,
        ]);
        if (
          result.unarchived.includes(session.sessionId) ||
          result.alreadyActive.includes(session.sessionId) ||
          result.notFound?.includes(session.sessionId)
        ) {
          removeMutated(session.sessionId);
          return;
        }
        const failure = result.errors.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        throw Object.assign(
          new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
          { body: failure },
        );
      });
    },
    [removeMutated, run, t, workspace.client],
  );

  // 【補足】削除。removed / notFound なら成功扱い。fileCleanupPending に含まれる場合は
  // 一覧からは消えたがディスク上のファイル削除が後回しになったことを通知する。
  const deleteSession = useCallback(
    async (session: DaemonStandaloneSessionSummary): Promise<boolean> => {
      const succeeded = await run(session.sessionId, async () => {
        const result = await workspace.client.deleteStandaloneSessions([
          session.sessionId,
        ]);
        if (
          !result.removed.includes(session.sessionId) &&
          !result.notFound.includes(session.sessionId)
        ) {
          const failure = result.errors.find(
            (entry) => entry.sessionId === session.sessionId,
          );
          throw Object.assign(
            new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
            { body: failure },
          );
        }
        if (result.fileCleanupPending.includes(session.sessionId)) {
          onNotice(t('sidebar.standaloneCleanupPending'));
        }
        removeMutated(session.sessionId);
      });
      return succeeded;
    },
    [onNotice, removeMutated, run, t, workspace.client],
  );

  // 【補足】セッションを開く（実処理は親の onLoadSession）。失敗時は世代番号を確認し、
  // その後に別の open が始まっていれば古い失敗として無視する。ライター排他による失敗は
  // 呼び出し側で別途表示されるためここではエラーを出さない【推測】。
  const openSession = useCallback(
    async (sessionId: string) => {
      const generation = ++openGenerationRef.current;
      openingSessionIdRef.current = sessionId;
      setSessionError(undefined);
      try {
        await onLoadSession(
          sessionId,
          sessionsRef.current.find((session) => session.sessionId === sessionId)
            ?.displayName,
        );
      } catch (error) {
        if (generation !== openGenerationRef.current) return;
        if (isSessionWriterBlockedCode(getDaemonErrorCode(error))) return;
        console.warn('[web-shell] standalone session load failed:', error);
        setSessionError({
          sessionId,
          kind: 'open',
          messageKey: 'session.loadFailed',
          retry: () => {
            void openSession(sessionId);
          },
        });
      }
    },
    [onLoadSession],
  );

  // 【補足】描画しない条件: 機能未対応 / 読み込み完了で 0 件かつエラー無し /
  // （hideWhenSearchEmpty 指定時）検索結果が 0 件で続きも無い。
  // なお React のフックは条件分岐より前に全部呼ぶ必要があるため、早期 return はここに置かれている。
  if (!supported) return null;
  if (
    !loadError &&
    !sessionError &&
    !loading &&
    sessions.length === 0 &&
    !cursor
  ) {
    return null;
  }
  if (
    hideWhenSearchEmpty &&
    Boolean(query) &&
    !loadError &&
    !sessionError &&
    !loading &&
    !hasMore &&
    visibleSessions.length === 0
  ) {
    return null;
  }
  // 【補足】件数制限（プレビュー表示）は active 一覧かつ検索していないときだけ適用する。
  const sessionsLimited =
    archiveState === 'active' &&
    !query &&
    visibleSessions.length > visibleCount;
  const displayedSessions = sessionsLimited
    ? visibleSessions.slice(0, visibleCount)
    : visibleSessions;

  // 【補足】各行を呼び出し元の renderSession に描画させ、操作用コールバックを束ねて渡す。
  // onArchive / onUnarchive は一覧の種類に応じてどちらか一方だけ渡す（もう一方は undefined）。
  const renderRows = () =>
    displayedSessions.map((session) => {
      const isCurrent = session.sessionId === currentSessionId;
      return renderSession(session, {
        active: isCurrent,
        busy: busySessionId === session.sessionId,
        isArchived: archiveState === 'archived',
        onOpen: () => void openSession(session.sessionId),
        onRename: () => {
          setRenameCandidate(session);
          setRenameValue(sessionLabel(session));
        },
        onExport: () => {
          void run(session.sessionId, async () => {
            downloadExport(
              await workspace.client.exportStandaloneSession(
                session.sessionId,
                { format: 'html' },
              ),
            );
          });
        },
        onArchive:
          archiveState === 'active'
            ? () => void archiveSession(session)
            : undefined,
        onUnarchive:
          archiveState === 'archived'
            ? () => void unarchiveSession(session)
            : undefined,
        onDelete: () => setDeleteCandidate(session),
      });
    });

  // 【補足】UI 構成: 見出し（開閉ボタン、件数ラベル or 新規作成ボタン）→ セッション単位エラー →
  // 一覧取得エラー（再試行付き）→ 行一覧・空表示・「さらに表示」・「すべて表示」（次ページ取得）。
  // 名前変更ダイアログ（SessionRenameDialog）と削除確認ダイアログ（DialogShell）は section の外に置く。
  // 開閉ボタンで event.detail > 0（マウスクリック）のときだけ blur するのは、
  // キーボード操作時のフォーカスを維持するため【推測】。
  return (
    <>
      <section
        className={
          archiveState === 'active'
            ? workspaceStyles.section
            : `${workspaceStyles.section} mb-3`
        }
        aria-label={
          archiveState === 'active'
            ? t('sidebar.noWorkspaceSessions')
            : `${t('sidebar.archivedTitle')}: ${t('sidebar.noWorkspaceSessions')}`
        }
        data-testid={`standalone-${archiveState}-group`}
      >
        <div
          className={
            archiveState === 'active'
              ? sidebarStyles.projectsHeader
              : `${workspaceStyles.headerRow} group`
          }
        >
          <button
            type="button"
            className={
              archiveState === 'active'
                ? sidebarStyles.projectsHeaderToggle
                : workspaceStyles.header
            }
            aria-expanded={expanded}
            disabled={Boolean(query)}
            onClick={(event) => {
              const nextExpanded = !expanded;
              writeWorkspaceExpanded(expansionId, nextExpanded);
              setExpanded(nextExpanded);
              if (event.detail > 0) event.currentTarget.blur();
            }}
          >
            {archiveState === 'active' ? (
              <>
                <span>{t('sidebar.noWorkspaceSessions')}</span>
                {expanded ? (
                  <ChevronDownIcon size={14} aria-hidden="true" />
                ) : (
                  <ChevronRightIcon size={14} aria-hidden="true" />
                )}
              </>
            ) : (
              <>
                <CircleDashedIcon
                  className={workspaceStyles.folderIcon}
                  size={14}
                  strokeWidth={1.4}
                  aria-hidden="true"
                />
                <span className={workspaceStyles.headerContent}>
                  <span className={workspaceStyles.name}>
                    {t('sidebar.noWorkspaceSessions')}
                  </span>
                </span>
              </>
            )}
          </button>
          {archiveState === 'archived' && groupCountLabel && (
            <span className="ml-auto shrink-0 pr-1 text-xs tabular-nums text-muted-foreground">
              {groupCountLabel(visibleSessions.length, Boolean(cursor))}
            </span>
          )}
          {archiveState === 'active' && onNewSession && (
            <div className={sidebarStyles.projectsHeaderActions}>
              <button
                className={sidebarStyles.workspaceHeaderAction}
                type="button"
                title={t('sidebar.newTask')}
                aria-label={t('sidebar.newTask')}
                disabled={newSessionDisabled}
                onClick={onNewSession}
              >
                <SquarePenIcon size={16} strokeWidth={1.2} />
              </button>
            </div>
          )}
        </div>
        {sessionError && (
          <div role="alert" className="px-2 py-1 text-xs text-muted-foreground">
            <span>
              {sessionError.sessionId.slice(0, 8)}: {t(sessionError.messageKey)}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busySessionId}
              onClick={sessionError.retry}
            >
              {t('common.retry')}
            </Button>
          </div>
        )}
        {loadError && (
          <div role="alert" className="px-2 py-1 text-xs text-muted-foreground">
            {t('sidebar.standaloneLoadFailed')}
            <Button
              variant="ghost"
              size="sm"
              disabled={loading || loadingMore}
              onClick={() => {
                void (loadError.cursor ? loadMore() : load(true));
              }}
            >
              {t('common.retry')}
            </Button>
          </div>
        )}
        {(expanded || Boolean(query)) && (
          <div
            className={
              archiveState === 'active'
                ? sidebarStyles.pinnedSessionList
                : 'flex flex-col gap-1.5'
            }
          >
            {archiveState === 'archived'
              ? displayedSessions.length > 0 && (
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {renderRows()}
                  </div>
                )
              : renderRows()}
            {!loading &&
              !loadError &&
              visibleSessions.length === 0 &&
              (archiveState === 'active' || !hasMore) && (
                <div className={workspaceStyles.empty}>
                  {archiveState === 'active'
                    ? t('sidebar.noSessions')
                    : t('sidebar.archivedEmpty')}
                </div>
              )}
            {sessionsLimited && (
              <button
                type="button"
                className={sidebarStyles.showAllSessions}
                onClick={() =>
                  setVisibleCount(
                    (count) => count + SIDEBAR_SESSION_EXPAND_STEP,
                  )
                }
              >
                {t('sidebar.showMoreSessions', {
                  count: Math.min(
                    SIDEBAR_SESSION_EXPAND_STEP,
                    visibleSessions.length - visibleCount,
                  ),
                })}
              </button>
            )}
            {cursor && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full"
                disabled={loading || loadingMore}
                onClick={() => void loadMore()}
              >
                {t('sidebar.showAllSessions')}
              </Button>
            )}
          </div>
        )}
      </section>
      {renameCandidate && (
        <SessionRenameDialog
          value={renameValue}
          busy={busySessionId === renameCandidate.sessionId}
          onChange={setRenameValue}
          onClose={() => setRenameCandidate(undefined)}
          onSubmit={(displayName) => {
            void run(renameCandidate.sessionId, async () => {
              await workspace.client.renameStandaloneSession(
                renameCandidate.sessionId,
                displayName,
              );
              setSessions((current) =>
                current.map((session) =>
                  session.sessionId === renameCandidate.sessionId
                    ? { ...session, displayName }
                    : session,
                ),
              );
              onRenameSession?.(renameCandidate.sessionId, displayName);
            }).then((succeeded) => {
              if (succeeded) setRenameCandidate(undefined);
            });
          }}
        />
      )}
      {deleteCandidate && (
        <DialogShell
          title={t('sidebar.delete')}
          size="sm"
          onClose={() => setDeleteCandidate(undefined)}
        >
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              {t('sidebar.standaloneDeleteConfirm')}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setDeleteCandidate(undefined)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  void deleteSession(deleteCandidate).then((succeeded) => {
                    if (succeeded) setDeleteCandidate(undefined);
                  });
                }}
              >
                {t('sidebar.delete')}
              </Button>
            </div>
          </div>
        </DialogShell>
      )}
    </>
  );
}
