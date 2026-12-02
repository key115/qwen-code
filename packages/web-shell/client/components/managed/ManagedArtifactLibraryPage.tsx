// 【補足】このファイルの役割: マネージドエージェントの「成果物ライブラリ（artifact library）」ダイアログ。
// ワークスペース内の全セッションが生成した成果物（ツール出力等）を一覧し、選択したものを
// ManagedToolResultPanel.tsx の ManagedArtifactContent でプレビュー/ダウンロードできるようにする。
// ManagedSessionsPage.tsx から開かれる。一覧取得は library.listArtifacts()（カーソルページング、50 件ずつ）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedArtifactContent } from './ManagedToolResultPanel';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import type {
  ManagedArtifact,
  ManagedToolResultReader,
  ManagedWorkspaceArtifactReader,
} from './managed-tool-result-types';

/**
 * Workspace-wide artifact library: one cursor page across the workspace's
 * sessions, with the session-scoped reader reused for preview and download.
 *
 * 日本語
 * ワークスペース全体の成果物ライブラリ: ワークスペースの全セッションをまたいだ 1 本のカーソル
 * ページングで一覧し、プレビューとダウンロードにはセッション単位のリーダーを再利用する。
 */
export function ManagedArtifactLibraryPage({
  library,
  reader,
  workspaceId,
  workspaceLabel,
  clientId,
  sessions,
  onClose,
}: {
  library: ManagedWorkspaceArtifactReader;
  reader: ManagedToolResultReader;
  workspaceId: string;
  workspaceLabel: string;
  clientId: string;
  sessions: ManagedAgentSessionSummary[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [rows, setRows] = useState<ManagedArtifact[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const pageAbort = useRef<AbortController | undefined>(undefined);
  // 【補足】pageAbort は「もっと見る」で発行した追加読み込みの AbortController。初回読み込みの effect の
  // cleanup でこれも中断し、ワークスペース切り替え後に古い追加ページが混ざらないようにする。
  // titles は sessionId → セッションタイトルの対応表（一覧の各行にセッション名を表示するため）。
  const titles = useMemo(
    () =>
      new Map(sessions.map((session) => [session.sessionId, session.title])),
    [sessions],
  );

  // 【補足】初回（およびワークスペース変更・「更新」ボタンで revision が増えたとき）の読み込み。
  // 一覧と選択をリセットし、1 ページ目を取得して先頭の成果物を選択状態にする。
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError(undefined);
    setRows([]);
    setSelectedId(undefined);
    setNextCursor(undefined);
    void library
      .listArtifacts(workspaceId, { clientId, signal: abort.signal, limit: 50 })
      .then(
        (page) => {
          if (abort.signal.aborted) return;
          setRows(page.data.map((entry) => entry.artifact));
          setSelectedId(page.data[0]?.artifact.id);
          setNextCursor(
            page.hasMore ? (page.nextCursor ?? undefined) : undefined,
          );
          setLoading(false);
        },
        (failure: unknown) => {
          if (abort.signal.aborted) return;
          setError(failure);
          setLoading(false);
        },
      );
    return () => {
      abort.abort();
      pageAbort.current?.abort();
    };
  }, [library, workspaceId, clientId, revision]);

  // 【補足】次ページの追加読み込み。id をキーに Map で重複除去しながら既存の行に追記する。
  const loadMore = async () => {
    if (!nextCursor || loading) return;
    const abort = new AbortController();
    pageAbort.current = abort;
    setLoading(true);
    setError(undefined);
    try {
      const page = await library.listArtifacts(workspaceId, {
        clientId,
        signal: abort.signal,
        cursor: nextCursor,
        limit: 50,
      });
      if (abort.signal.aborted) return;
      setRows((current) => [
        ...new Map(
          [...current, ...page.data.map((entry) => entry.artifact)].map(
            (artifact) => [artifact.id, artifact],
          ),
        ).values(),
      ]);
      setNextCursor(page.hasMore ? (page.nextCursor ?? undefined) : undefined);
    } catch (failure) {
      if (!abort.signal.aborted) setError(failure);
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  };

  const sessionLabel = (sessionId: string) =>
    titles.get(sessionId) ||
    `${t('managed.artifactLibrary.sessionFallback')} ${sessionId.slice(0, 8)}`;
  const selected = rows.find((artifact) => artifact.id === selectedId);
  // 【補足】プレビュー部分の key に revision 等を含めることで、成果物や「更新」操作が変わったときに
  // ManagedArtifactContent を作り直し（再マウント）、内部状態を確実にリセットする。
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
        aria-describedby="managed-artifact-library-description"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {t('managed.artifactLibrary.title')} · {workspaceLabel}
          </DialogTitle>
          <DialogDescription id="managed-artifact-library-description">
            {t('managed.artifactLibrary.description')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('managed.artifactLibrary.refresh')}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t('managed.artifactLibrary.close')}
          </Button>
        </div>
        {loading && <p role="status">{t('managed.loading')}</p>}
        {error !== undefined && <LibraryError error={error} />}
        {!loading && error === undefined && rows.length === 0 && (
          <p>{t('managed.artifactLibrary.empty')}</p>
        )}
        {rows.length > 0 && (
          <div
            className="flex flex-col gap-2"
            role="group"
            aria-label={t('managed.artifactLibrary.title')}
          >
            {rows.map((artifact) => (
              <Button
                key={artifact.id}
                variant={artifact.id === selectedId ? 'secondary' : 'outline'}
                aria-pressed={artifact.id === selectedId}
                className="justify-start"
                onClick={() => setSelectedId(artifact.id)}
              >
                <span className="flex flex-wrap items-center gap-2">
                  <span>
                    {artifact.stream_role} ·{' '}
                    {artifact.byte_length.toLocaleString()} B
                  </span>
                  <span>{sessionLabel(artifact.session_id)}</span>
                  <span>{new Date(artifact.created_at).toLocaleString()}</span>
                  {artifact.availability === 'unavailable' && (
                    <span>{t('managed.artifactLibrary.unavailableBadge')}</span>
                  )}
                </span>
              </Button>
            ))}
          </div>
        )}
        {nextCursor && (
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => void loadMore()}
          >
            {t('managed.more')}
          </Button>
        )}
        {selected && (
          <ManagedArtifactContent
            key={`${workspaceId}:${selected.id}:${selected.revision}:${revision}`}
            artifact={selected}
            reader={reader}
            clientId={clientId}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// 【補足】読み込みエラーの表示。404 はコードで区別する: workspace_not_found はワークスペースへのアクセス権が
// 失効した場合、それ以外の 404 はこの機能がデプロイで無効（未提供）な場合として扱う。
function LibraryError({ error }: { error: unknown }) {
  const { t } = useI18n();
  if (error instanceof JavaManagedAgentHttpError && error.status === 404) {
    // A revoked workspace grant answers workspace_not_found; only the
    // deployment gate's artifact_not_found means the feature is absent.
    // ワークスペースへの権限付与が取り消されると workspace_not_found が返る。機能自体が無いことを
    // 意味するのは、デプロイのゲートが返す artifact_not_found だけである。
    if (error.code === 'workspace_not_found') {
      return <p role="alert">{t('managed.artifactLibrary.workspaceGone')}</p>;
    }
    return <p role="alert">{t('managed.artifactLibrary.unavailable')}</p>;
  }
  return (
    <p role="alert">
      {t('managed.artifactLibrary.loadFailed')}{' '}
      {error instanceof Error ? error.message : String(error)}
    </p>
  );
}
