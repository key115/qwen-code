// 【補足】このファイルの役割: ワークスペース全体の「成果物ライブラリ」ページ。
// ワークスペース内の全セッション（稼働中・アーカイブ済み）が生成した成果物（artifact）を横断的に一覧し、
// 絞り込み検索・段階的な表示件数拡張・選択した成果物の詳細プレビューを提供する。
// App.tsx から <WorkspaceArtifactLibraryPage ... /> として描画される。
// 一覧データの取得（セッションごとのスキャン・進捗・エラー）は hooks/useWorkspaceArtifactLibrary.ts、
// 詳細表示は ArtifactPanel.tsx の ArtifactDetail、行クリック時の振る舞いの決定は
// artifactUtils.ts の classifyWorkspaceArtifactDispatch() が担う。

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  useConnection,
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  useWorkspaceArtifactLibrary,
  type WorkspaceArtifactLibraryReader,
  type WorkspaceArtifactLibraryRequestError,
  type WorkspaceArtifactLibraryRow,
} from '../../hooks/useWorkspaceArtifactLibrary';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import { FileTypeIcon } from '../FileTypeIcon';
import { Button } from '../ui/button';
import { ArtifactDetail } from './ArtifactPanel';
import {
  artifactDisplayName,
  classifyWorkspaceArtifactDispatch,
  formatArtifactSize,
} from './artifactUtils';
import { useArtifactWorkspaceTarget } from './useArtifactWorkspaceTarget';
import styles from './WorkspaceArtifactLibraryPage.module.css';

// 【補足】一度に描画する行数と「さらに読み込む」1 回あたりの増分。大量の成果物で DOM が重くなるのを防ぐ。
export const DEFAULT_ARTIFACT_LIBRARY_RENDER_STEP = 50;

// 【補足】props:
// - onOpenSession: 行のセッション名リンクで、そのセッションを開く。
// - onJumpToSessionArtifact: 生成元セッションへ移動し、その成果物を表示する（web プレビューのスナップショット用）。
// - reader / features / isSessionLive: テストや埋め込み用の差し替え口。未指定なら daemon の
//   ワークスペース操作・機能一覧・セッションカタログを使う。
// - renderLimitStep: 段階的に描画する件数の刻み。
export interface WorkspaceArtifactLibraryPageProps {
  workspaceCwd: string | undefined;
  onOpenSession: (
    sessionId: string,
    archiveState: 'active' | 'archived',
  ) => void;
  onJumpToSessionArtifact: (
    sessionId: string,
    artifactId: string,
    archiveState: 'active' | 'archived',
  ) => void;
  reader?: WorkspaceArtifactLibraryReader;
  features?: readonly string[];
  isSessionLive?: (sessionId: string) => boolean;
  renderLimitStep?: number;
}

// 【補足】セッションの表示名。名前が無ければ「接頭辞 + セッション id の先頭 8 文字」にする。
// Pick<T, K> は型 T から指定キーだけを取り出すユーティリティ型。
function formatSessionLabel(
  row: Pick<WorkspaceArtifactLibraryRow, 'sessionId' | 'session'>,
  fallbackPrefix: string,
): string {
  const name = row.session.displayName?.trim();
  return name && name.length > 0
    ? name
    : `${fallbackPrefix} ${row.sessionId.slice(0, 8)}`;
}

// 【補足】一覧取得リクエストのエラーを利用者向け文言に変換する。daemon の HTTP ステータスと
// エラーコードの組み合わせで、永続化が無効（409）・ワークスペースのランタイムが利用不可（503）を判別する。
function describeRequestError(
  error: WorkspaceArtifactLibraryRequestError,
  t: (key: string) => string,
): string {
  if (error.status === 409 && error.code === 'artifact_library_unavailable') {
    return t('workspaceArtifactLibrary.persistenceUnavailable');
  }
  if (error.status === 503 && error.code === 'workspace_runtime_unavailable') {
    return t('workspaceArtifactLibrary.runtimeUnavailable');
  }
  return `${t('workspaceArtifactLibrary.loadFailed')} ${error.message}`;
}

export function WorkspaceArtifactLibraryPage({
  workspaceCwd,
  onOpenSession,
  onJumpToSessionArtifact,
  reader: readerProp,
  features: featuresProp,
  isSessionLive: isSessionLiveProp,
  renderLimitStep = DEFAULT_ARTIFACT_LIBRARY_RENDER_STEP,
}: WorkspaceArtifactLibraryPageProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const workspaceActions = useWorkspaceActions();
  const connection = useConnection();
  const reader = readerProp ?? workspaceActions;
  const features = featuresProp ?? workspace.capabilities?.features;
  const workspaceTarget = useArtifactWorkspaceTarget(workspaceCwd);

  // 【補足】セッションの稼働状態（live）の変化を購読する。変化のたびに liveRevision を増やし、
  // 下の checkSessionLive を作り直させて一覧の再描画を促す。useEffect から購読解除関数を返すことで
  // アンマウント時・依存変更時に自動的に購読を解除する。
  const [liveRevision, setLiveRevision] = useState(0);
  useEffect(() => {
    if (isSessionLiveProp || !workspaceCwd || !workspace.client) return;
    const store = getSessionCatalogStore(workspace.client);
    return store.subscribeLiveSessions(workspaceCwd, () => {
      setLiveRevision((value) => value + 1);
    });
  }, [isSessionLiveProp, workspace.client, workspaceCwd]);

  // 【補足】あるセッションが現在稼働中か判定する。優先順位: props の判定関数 → 現在接続中のセッション →
  // セッションカタログストアの稼働セッション一覧。`void liveRevision;` は値を使わないが、
  // 依存配列に入れた liveRevision を「読んでいる」ことを明示するための記述【推測】。
  const checkSessionLive = useCallback(
    (sessionId: string): boolean => {
      if (isSessionLiveProp) return isSessionLiveProp(sessionId);
      if (
        connection.sessionId === sessionId &&
        connection.status === 'connected'
      )
        return true;
      if (!workspaceCwd || !workspace.client) return false;
      void liveRevision;
      return (
        getSessionCatalogStore(workspace.client).getLiveSession(
          workspaceCwd,
          sessionId,
        ) !== undefined
      );
    },
    [
      connection.sessionId,
      connection.status,
      isSessionLiveProp,
      liveRevision,
      workspace.client,
      workspaceCwd,
    ],
  );

  const library = useWorkspaceArtifactLibrary({
    workspaceSelector: workspaceCwd,
    reader,
    features,
  });

  // 【補足】UI 状態: 絞り込み文字列、選択行、詳細を「起動」した行と、その再起動回数（nonce）、描画件数上限。
  const [filterText, setFilterText] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [activatedKey, setActivatedKey] = useState<string | undefined>(
    undefined,
  );
  const [activationNonce, setActivationNonce] = useState(0);
  const [renderLimit, setRenderLimit] = useState(renderLimitStep);

  // 【補足】ワークスペースが切り替わったら絞り込みと選択をリセットする。
  useEffect(() => {
    setFilterText('');
    setSelectedKey(undefined);
    setActivatedKey(undefined);
  }, [workspaceCwd]);

  // 【補足】一覧が再取得された（generation が変わった）ときなどに描画件数を初期値に戻す。
  useEffect(() => {
    setRenderLimit(renderLimitStep);
  }, [library.owner?.generation, library.owner?.workspaceKey, renderLimitStep]);

  const sessionFallback = t('workspaceArtifactLibrary.sessionFallback');
  const normalizedFilter = filterText.trim().toLowerCase();

  // 【補足】タイトル・説明・パス・セッション名のいずれかに絞り込み文字列（小文字化済み）を含む行だけ残す。
  const filteredRows = useMemo(() => {
    if (!normalizedFilter) return library.rows;
    return library.rows.filter((row) => {
      const title = artifactDisplayName(row.artifact).toLowerCase();
      const description = (row.artifact.description ?? '').toLowerCase();
      const path = (row.artifact.workspacePath ?? '').toLowerCase();
      const label = formatSessionLabel(row, sessionFallback).toLowerCase();
      return (
        title.includes(normalizedFilter) ||
        description.includes(normalizedFilter) ||
        path.includes(normalizedFilter) ||
        label.includes(normalizedFilter)
      );
    });
  }, [library.rows, normalizedFilter, sessionFallback]);

  const visibleRows = useMemo(
    () => filteredRows.slice(0, renderLimit),
    [filteredRows, renderLimit],
  );

  // The list is the page's landing view: nothing is selected or previewed
  // until the user clicks a row (#18508). A passive fallback also had to be
  // re-decided on every liveness poll, so it could not keep a user choice
  // once that row went cold.
  // 日本語
  // 一覧はこのページの初期表示であり、ユーザーが行をクリックするまでは何も選択・プレビューしない（#18508）。
  // 受動的なフォールバック選択は、稼働状態のポーリングのたびに決め直す必要があったため、
  // その行が非稼働（cold）になった時点でユーザーの選択を保てなかった。
  const selectedRow = useMemo(() => {
    if (!selectedKey) return undefined;
    return filteredRows.find((row) => row.key === selectedKey);
  }, [filteredRows, selectedKey]);

  // 【補足】行クリック時の処理。web プレビューのスナップショットで生成元セッションが非稼働なら、
  // このページ内では表示できないためセッションへジャンプする。それ以外は選択して詳細を表示する。
  // activationNonce を増やすと ArtifactDetail の key が変わり、同じ行の再クリックでも詳細を作り直す。
  const handleRowActivate = (row: WorkspaceArtifactLibraryRow) => {
    const dispatch = classifyWorkspaceArtifactDispatch(
      row.artifact,
      checkSessionLive(row.sessionId),
    );
    if (dispatch.kind === 'jump_web_preview_snapshot') {
      onJumpToSessionArtifact(
        row.sessionId,
        row.artifact.id,
        row.session.archiveState,
      );
      return;
    }
    setSelectedKey(row.key);
    setActivatedKey(row.key);
    setActivationNonce((value) => value + 1);
  };

  // 【補足】スキャン進捗の表示（総数が分かれば「受信数/総数」、分からなければ受信数のみ）。
  const progressCounter =
    library.progress.total !== undefined
      ? `${library.progress.received}/${library.progress.total}`
      : `${library.progress.received}`;

  // 【補足】描画構成: ツールバー（説明・絞り込み・再読み込み）→ 状態バー（スキャン中／完了／エラーあり）→
  // 部分結果バナー・リクエストエラーバナー → セッション単位のエラー一覧 → 空表示 →
  // 一覧（左）と詳細ペイン（右）。詳細の onSnapshotSessionNotFound は、起動した行についてのみ、
  // スナップショットの元セッションが見つからない場合にセッションへジャンプさせる。
  return (
    <div
      className={styles.container}
      data-testid="workspace-artifact-library-page"
    >
      <div className={styles.toolbar}>
        <p className={styles.description}>
          {t('workspaceArtifactLibrary.description')}
        </p>
        <div className={styles.toolbarControls}>
          <input
            type="search"
            className={styles.filterInput}
            data-testid="workspace-artifact-library-filter"
            placeholder={t('workspaceArtifactLibrary.filterPlaceholder')}
            aria-label={t('workspaceArtifactLibrary.filterPlaceholder')}
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            data-testid="workspace-artifact-library-refresh"
            onClick={library.refresh}
          >
            {t('workspaceArtifactLibrary.refresh')}
          </Button>
        </div>
      </div>

      <div
        className={styles.statusBar}
        role="status"
        data-testid="workspace-artifact-library-status"
      >
        {library.scanning && (
          <span>
            {t('workspaceArtifactLibrary.scanning')} ({progressCounter})
          </span>
        )}
        {!library.scanning &&
          library.complete &&
          library.sessionErrors.length === 0 && (
            <span>
              {t('workspaceArtifactLibrary.enumerationComplete')} (
              {progressCounter})
            </span>
          )}
        {!library.scanning &&
          library.complete &&
          library.sessionErrors.length > 0 && (
            <span>
              {t('workspaceArtifactLibrary.finishedWithErrors')} (
              {progressCounter})
            </span>
          )}
      </div>

      {library.partial && !library.requestError && (
        <div
          className={styles.banner}
          role="alert"
          data-testid="workspace-artifact-library-partial-banner"
        >
          <span>
            {t('workspaceArtifactLibrary.partialBanner')} ({progressCounter})
          </span>
          <Button variant="outline" size="sm" onClick={library.refresh}>
            {t('workspaceArtifactLibrary.retry')}
          </Button>
        </div>
      )}

      {library.requestError && (
        <div
          className={`${styles.banner} ${styles.errorBanner}`}
          role="alert"
          data-testid="workspace-artifact-library-request-error"
        >
          <span>{describeRequestError(library.requestError, t)}</span>
          <Button variant="outline" size="sm" onClick={library.refresh}>
            {t('workspaceArtifactLibrary.retry')}
          </Button>
        </div>
      )}

      {library.sessionErrors.length > 0 && (
        <div
          className={styles.sessionErrors}
          role="region"
          aria-label={t('workspaceArtifactLibrary.sessionErrorsTitle')}
          data-testid="workspace-artifact-library-session-errors"
        >
          <strong>{t('workspaceArtifactLibrary.sessionErrorsTitle')}</strong>
          <ul className={styles.sessionErrorsList}>
            {library.sessionErrors.map((err) => (
              <li key={err.sessionId}>
                <code>{err.sessionId.slice(0, 8)}</code> · {err.code}:{' '}
                {err.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!library.scanning &&
        library.complete &&
        !library.requestError &&
        library.rows.length === 0 &&
        library.sessionErrors.length === 0 && (
          <p
            className={styles.emptyState}
            data-testid="workspace-artifact-library-empty"
          >
            {t('workspaceArtifactLibrary.empty')}
          </p>
        )}

      {library.rows.length > 0 && filteredRows.length === 0 && (
        <p
          className={styles.emptyState}
          data-testid="workspace-artifact-library-filter-empty"
        >
          {t('workspaceArtifactLibrary.filterEmpty')}
        </p>
      )}

      {visibleRows.length > 0 && (
        <div className={styles.body}>
          <div className={styles.listPane}>
            <ul
              className={styles.rows}
              data-testid="workspace-artifact-library-rows"
            >
              {visibleRows.map((row) => {
                const displayName = artifactDisplayName(row.artifact);
                const sessionLabel = formatSessionLabel(row, sessionFallback);
                const size = formatArtifactSize(row.artifact.sizeBytes);
                const timestamp =
                  row.artifact.updatedAt || row.artifact.createdAt;
                const isSelected = selectedRow?.key === row.key;
                const isArchived = row.session.archiveState === 'archived';
                const dispatch = classifyWorkspaceArtifactDispatch(
                  row.artifact,
                  checkSessionLive(row.sessionId),
                );
                return (
                  <li
                    key={row.key}
                    className={`${styles.rowCard} ${
                      isSelected ? styles.rowCardSelected : ''
                    }`}
                    data-testid="workspace-artifact-library-row"
                    data-artifact-id={row.artifact.id}
                    data-session-id={row.sessionId}
                  >
                    <button
                      type="button"
                      className={styles.rowSelectButton}
                      onClick={() => handleRowActivate(row)}
                      aria-pressed={
                        dispatch.kind === 'jump_web_preview_snapshot'
                          ? undefined
                          : isSelected
                      }
                      title={
                        dispatch.kind === 'jump_web_preview_snapshot'
                          ? t('workspaceArtifactLibrary.jumpToPreview')
                          : displayName
                      }
                    >
                      <span className={styles.rowTitleGroup}>
                        <FileTypeIcon
                          name={
                            row.artifact.workspacePath ?? row.artifact.title
                          }
                          mimeType={row.artifact.mimeType}
                          size={16}
                          strokeWidth={1.7}
                          aria-hidden
                        />
                        <span className={styles.rowTitle}>{displayName}</span>
                      </span>
                      {size && <span>{size}</span>}
                    </button>
                    <div className={styles.rowMeta}>
                      <button
                        type="button"
                        className={styles.sessionLink}
                        data-testid="workspace-artifact-library-session-link"
                        onClick={() =>
                          onOpenSession(row.sessionId, row.session.archiveState)
                        }
                        title={t('workspaceArtifactLibrary.openSession')}
                      >
                        <span>{sessionLabel}</span>
                        <span className={styles.archiveBadge}>
                          {t(
                            isArchived
                              ? 'workspaceArtifactLibrary.archivedBadge'
                              : 'workspaceArtifactLibrary.activeBadge',
                          )}
                        </span>
                      </button>
                      {timestamp && (
                        <time dateTime={timestamp}>
                          {new Date(timestamp).toLocaleString()}
                        </time>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {filteredRows.length > visibleRows.length && (
              <Button
                variant="outline"
                size="sm"
                data-testid="workspace-artifact-library-load-more"
                onClick={() =>
                  setRenderLimit((current) => current + renderLimitStep)
                }
              >
                {t('workspaceArtifactLibrary.loadMore')} ({visibleRows.length}/
                {filteredRows.length})
              </Button>
            )}
          </div>
          {selectedRow && workspaceTarget && (
            <div
              className={styles.detailPane}
              data-testid="workspace-artifact-library-detail"
            >
              <ArtifactDetail
                key={`${selectedRow.key}:${
                  selectedRow.key === activatedKey ? activationNonce : 0
                }`}
                artifact={selectedRow.artifact}
                sourceSessionId={selectedRow.sessionId}
                workspaceActions={workspaceTarget.actions}
                onSnapshotSessionNotFound={
                  selectedRow.key === activatedKey
                    ? () =>
                        onJumpToSessionArtifact(
                          selectedRow.sessionId,
                          selectedRow.artifact.id,
                          selectedRow.session.archiveState,
                        )
                    : undefined
                }
              />
            </div>
          )}
          {!(selectedRow && workspaceTarget) && (
            <p
              className={styles.selectPrompt}
              data-testid="workspace-artifact-library-select-prompt"
            >
              {t('workspaceArtifactLibrary.selectPrompt')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
