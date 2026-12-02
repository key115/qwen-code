// 【補足】このファイルの役割: マネージドエージェントの「アーカイブ済みセッション」一覧（サイドバー内）。
// ManagedSessionsPage.tsx から描画される。provider.listSessions({ archiveState: 'archived' }) を
// 50 件ずつカーソルでページングして取得し、「もっと見る」で次ページを追記する。
// 件数・読み込み中・エラーの状態は onStatusChange で親（サイドバー等）に通知し、
// ManagedAgentWebShell.tsx / sidebar/WebShellSidebar.tsx が ManagedArchivedSessionsStatus 型を参照している。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

// 【補足】親へ通知する一覧の状態（件数・読み込み中か・エラーか）。
export interface ManagedArchivedSessionsStatus {
  count: number;
  loading: boolean;
  error: boolean;
}

export function ManagedArchivedSessions({
  provider,
  clientId,
  sessionId,
  active,
  onSelectSession,
  renderSessionActions,
  onSessionsChange,
  onStatusChange,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  sessionId?: string;
  active: boolean;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  renderSessionActions: (session: ManagedAgentSessionSummary) => ReactNode;
  onSessionsChange: (sessions: ManagedAgentSessionSummary[]) => void;
  onStatusChange?: (status: ManagedArchivedSessionsStatus) => void;
}) {
  const { t } = useI18n();
  const [cursor, setCursor] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<{
    sessions: ManagedAgentSessionSummary[];
    nextCursor?: string;
    loading: boolean;
    error?: string;
  }>({ sessions: [], loading: true });

  // 【補足】cursor（次ページ）か attempt（再試行ボタン）が変わるたびに 1 ページ取得する。
  // 既存の一覧と新しいページを Map で sessionId をキーに重複除去しながら結合する
  // （Map は挿入順を保つので表示順は維持され、同じ ID は新しい値で上書きされる）。
  // cleanup で AbortController を中断し、古いリクエストの結果を反映しないようにする。
  useEffect(() => {
    const abort = new AbortController();
    setPage((current) => ({ ...current, loading: true, error: undefined }));
    void provider
      .listSessions({
        clientId,
        archiveState: 'archived',
        limit: 50,
        cursor,
        signal: abort.signal,
      })
      .then((result) => {
        if (abort.signal.aborted) return;
        setPage((current) => ({
          sessions: [
            ...new Map(
              [...current.sessions, ...result.sessions].map((session) => [
                session.sessionId,
                session,
              ]),
            ).values(),
          ],
          nextCursor: result.nextCursor,
          loading: false,
        }));
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setPage((current) => ({
            ...current,
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          }));
      });
    return () => abort.abort();
  }, [provider, clientId, cursor, attempt]);

  useEffect(
    () => onSessionsChange(page.sessions),
    [onSessionsChange, page.sessions],
  );
  // Hold the host callback in a ref: it is commonly an inline arrow whose
  // identity changes on every host render, and re-running on that identity
  // would emit a fresh status object forever (render → emit → render).
  // ホストのコールバックは ref に保持する: これは多くの場合インラインのアロー関数で、ホストが
  // 再描画されるたびに参照（identity）が変わる。その参照の変化で effect を再実行すると、毎回新しい
  // 状態オブジェクトを通知し続けることになる（描画 → 通知 → 描画 の無限ループ）。
  const statusChange = useRef(onStatusChange);
  useEffect(() => {
    statusChange.current = onStatusChange;
  }, [onStatusChange]);
  const statusCount = page.sessions.length;
  const statusLoading = page.loading;
  const statusError = Boolean(page.error);
  // Presence, not identity: a host may supply the callback only after the
  // list has settled (a props update or `shell.update`), and the ref alone
  // would never deliver the current status to it.
  // 参照ではなく「有無」を依存にする: ホストは一覧が確定した後になって初めてコールバックを渡すことが
  // ある（props の更新や `shell.update`）。ref だけでは、そのコールバックへ現在の状態が届かない。
  const hasStatusChange = onStatusChange !== undefined;
  useEffect(() => {
    statusChange.current?.({
      count: statusCount,
      loading: statusLoading,
      error: statusError,
    });
  }, [statusCount, statusLoading, statusError, hasStatusChange]);

  return (
    <div data-managed-archived-sessions>
      {page.sessions.map((session) => (
        <div key={session.sessionId} className="flex min-w-0 items-center">
          <Button
            variant={
              active && sessionId === session.sessionId ? 'secondary' : 'ghost'
            }
            className="h-auto min-w-0 flex-1 justify-start py-2 text-left"
            aria-current={
              active && sessionId === session.sessionId ? 'page' : undefined
            }
            onClick={() =>
              onSelectSession(session.sessionId, session.workspace?.workspaceId)
            }
          >
            <span className="truncate">
              {session.title || session.sessionId}
            </span>
          </Button>
          {renderSessionActions(session)}
        </div>
      ))}
      {page.loading && <p role="status">{t('managed.loading')}</p>}
      {page.error && (
        <div>
          <p role="alert">{page.error}</p>
          <Button
            variant="ghost"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t('managed.retry')}
          </Button>
        </div>
      )}
      {page.nextCursor && !page.error && (
        <Button
          variant="ghost"
          disabled={page.loading}
          aria-label={`${t('managed.more')} ${t('sidebar.archivedTitle')}`}
          onClick={() => setCursor(page.nextCursor)}
        >
          {t('managed.more')}
        </Button>
      )}
    </div>
  );
}
