import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  FolderClosedIcon,
  FolderOpenIcon,
  LibraryBigIcon,
  SquarePenIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from '../sidebar/workspaceExpansion';
import sectionStyles from '../sidebar/WorkspaceSection.module.css';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentWorkspace,
} from './managed-agent-provider';

// 【補足】このファイルの役割: Web Shell のサイドバーで、Managed エージェントの Session 一覧を
// Workspace（作業ディレクトリのバインディング）ごとにフォルダー状にグループ化して表示するナビゲーション。
// - 呼び出し元: ManagedSessionsPage.tsx（サイドバー描画部）。
// - Workspace 一覧は provider.workspaceBinding.list()（カーソル方式のページング）で取得する。
// - 各グループの開閉状態は ../sidebar/workspaceExpansion.ts で localStorage 等に保存され、再訪時も維持される。
// - 検索文字列 search で Workspace 名または Session タイトル／ID を部分一致フィルタする。

// 【補足】1 つのフォルダー（グループ）分のデータ。workspace が無いグループは
// Workspace に属さない Session（workspaceId が undefined）か、一覧にまだ載っていない Workspace を表す。
interface WorkspaceNavigationGroup {
  workspace?: ManagedAgentWorkspace;
  sessions: ManagedAgentSessionSummary[];
}

// 【補足】主な props:
// - sessions: 親が取得済みの Session 一覧（ここでは Workspace ごとに振り分けるだけ）
// - revision: 親が値を増やすと Workspace 一覧を再読み込みする
// - onWorkspacesChange: 取得した Workspace 一覧を親へ通知（未対応サーバーなら空配列）
// - renderSessionActions: 各 Session 行に付けるメニュー等を親が描画するための render prop
export function ManagedWorkspaceNavigation({
  provider,
  clientId,
  sessions,
  sessionId,
  workspaceId,
  active,
  search,
  revision,
  onSelectWorkspace,
  onSelectSession,
  onWorkspacesChange,
  onOpenArtifactLibrary,
  renderSessionActions,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  sessions: ManagedAgentSessionSummary[];
  sessionId?: string;
  workspaceId?: string;
  active: boolean;
  search: string;
  revision: number;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
}) {
  const { t } = useI18n();
  // 【補足】`!` は非 null アサーション。このコンポーネントは workspaceBinding 対応のプロバイダーでのみ
  // 描画される前提（呼び出し側で確認済み）。
  const binding = provider.workspaceBinding!;
  const [workspaces, setWorkspaces] = useState<ManagedAgentWorkspace[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  // 【補足】supported: サーバーが Workspace 機能に対応しているか。artifactLibrary: Workspace 単位の
  // 成果物ライブラリ機能に対応しているか（どちらも一覧レスポンスに含まれる）。
  const [supported, setSupported] = useState(false);
  const [artifactLibrary, setArtifactLibrary] = useState(false);
  const [error, setError] = useState<string>();
  // 【補足】lifetime は初回読み込みの AbortController（loadMore もこれに従い、再読み込みで古い結果を捨てる）。
  // busy は「次ページ読み込み中」の二重実行防止フラグ（state だと非同期に反映されるので ref を使う）。
  const lifetime = useRef<AbortController | undefined>(undefined);
  const busy = useRef(false);

  // 【補足】Workspace 一覧の初回読み込み。既定の Workspace（defaultWorkspace）も一覧に加え、
  // Map で workspaceId をキーに重複除去する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    busy.current = false;
    setLoading(true);
    setError(undefined);
    setNextCursor(undefined);
    void binding.list({ clientId, limit: 50, signal: abort.signal }).then(
      (page) => {
        if (abort.signal.aborted) return;
        setWorkspaces([
          ...new Map(
            [
              ...page.data,
              ...(page.defaultWorkspace ? [page.defaultWorkspace] : []),
            ].map((item) => [item.workspaceId, item]),
          ).values(),
        ]);
        setNextCursor(page.nextCursor);
        setSupported(page.supported);
        setArtifactLibrary(page.artifactLibrary === true);
        setLoading(false);
      },
      (failure: unknown) => {
        if (abort.signal.aborted) return;
        setSupported(false);
        setArtifactLibrary(false);
        setError(failure instanceof Error ? failure.message : String(failure));
        setLoading(false);
      },
    );
    return () => abort.abort();
  }, [binding, clientId, revision]);

  useEffect(() => {
    onWorkspacesChange?.(supported ? workspaces : []);
  }, [onWorkspacesChange, supported, workspaces]);

  async function loadMore() {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || busy.current || !nextCursor) return;
    busy.current = true;
    setLoading(true);
    setError(undefined);
    try {
      const page = await binding.list({
        clientId,
        cursor: nextCursor,
        limit: 50,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setWorkspaces((current) => [
        ...new Map(
          [...current, ...page.data].map((item) => [item.workspaceId, item]),
        ).values(),
      ]);
      setNextCursor(page.nextCursor);
      setSupported(page.supported);
      setArtifactLibrary(page.artifactLibrary === true);
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (!abort.signal.aborted) {
        busy.current = false;
        setLoading(false);
      }
    }
  }

  // 【補足】グループ化の手順:
  // 1. 取得済み Workspace ごとに空のグループを作る（Map は挿入順を保つので表示順は一覧順）。
  // 2. 各 Session をその workspaceId のグループへ追加（未知の ID なら新しいグループを作る）。
  // 3. 現在選択中の workspaceId のグループが無ければ空グループを追加（新規作成直後などでも表示されるように）。
  const groups = new Map<string | undefined, WorkspaceNavigationGroup>(
    workspaces.map((workspace) => [
      workspace.workspaceId,
      { workspace, sessions: [] },
    ]),
  );
  for (const session of sessions) {
    const id = session.workspace?.workspaceId;
    const group: WorkspaceNavigationGroup = groups.get(id) ?? { sessions: [] };
    group.sessions.push(session);
    groups.set(id, group);
  }
  if (workspaceId && !groups.has(workspaceId)) {
    groups.set(workspaceId, { sessions: [] });
  }
  // 【補足】検索フィルタ: Workspace 名（または ID）が一致すればそのグループの全 Session を表示し、
  // 一致しなければタイトル／ID が一致する Session だけ残す。どちらも無いグループは描画しない（下の map 内）。
  const query = search.trim().toLocaleLowerCase();
  return (
    <>
      {error && (
        <p role="alert" className={sectionStyles.error}>
          {t('managed.workspaceLoadFailed')} {error}
        </p>
      )}
      {loading && (
        <p role="status" className={sectionStyles.empty}>
          {t('managed.loading')}
        </p>
      )}
      {[...groups].map(([id, group]) => {
        const label =
          group.workspace?.displayName || id || t('managed.sessions');
        const matchesWorkspace =
          !query || `${label} ${id ?? ''}`.toLocaleLowerCase().includes(query);
        const visible = matchesWorkspace
          ? group.sessions
          : group.sessions.filter((session) =>
              `${session.title} ${session.sessionId}`
                .toLocaleLowerCase()
                .includes(query),
            );
        if (!matchesWorkspace && !visible.length) return null;
        return (
          <ManagedWorkspaceGroup
            key={JSON.stringify([provider.storageKey, id])}
            storageKey={JSON.stringify(['managed', provider.storageKey, id])}
            workspaceId={id}
            label={label}
            sessions={visible}
            sessionId={sessionId}
            active={active}
            searchActive={Boolean(query)}
            canCreate={supported && group.workspace?.canCreateSession === true}
            canOpenLibrary={
              artifactLibrary &&
              Boolean(provider.workspaceArtifacts) &&
              Boolean(provider.toolResults)
            }
            onSelectWorkspace={onSelectWorkspace}
            onSelectSession={onSelectSession}
            onOpenArtifactLibrary={onOpenArtifactLibrary}
            renderSessionActions={renderSessionActions}
          />
        );
      })}
      {!groups.size && !loading && !error && (
        <p className={sectionStyles.empty}>{t('managed.workspaceEmpty')}</p>
      )}
      {nextCursor && (
        <Button
          variant="ghost"
          disabled={loading}
          onClick={() => void loadMore()}
          aria-label={`${t('managed.more')} ${t('managed.workspaceLabel')}`}
        >
          {t('managed.more')} · {t('managed.workspaceLabel')}
        </Button>
      )}
    </>
  );
}

// 【補足】1 つの Workspace フォルダーの描画。ヘッダー（開閉ボタン・成果物ライブラリ・新規タスク）と
// Session 行の一覧を持つ。storageKey は開閉状態の保存キーで、プロバイダーと Workspace ID の組から作られる。
function ManagedWorkspaceGroup({
  storageKey,
  workspaceId,
  label,
  sessions,
  sessionId,
  active,
  searchActive,
  canCreate,
  canOpenLibrary,
  onSelectWorkspace,
  onSelectSession,
  onOpenArtifactLibrary,
  renderSessionActions,
}: {
  storageKey: string;
  workspaceId?: string;
  label: string;
  sessions: ManagedAgentSessionSummary[];
  sessionId?: string;
  active: boolean;
  searchActive: boolean;
  canCreate: boolean;
  canOpenLibrary: boolean;
  onSelectWorkspace?: (workspaceId: string) => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  onOpenArtifactLibrary?: (workspaceId: string, workspaceLabel: string) => void;
  renderSessionActions?: (session: ManagedAgentSessionSummary) => ReactNode;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded(storageKey),
  );
  const containsSelection = sessions.some(
    (item) => item.sessionId === sessionId,
  );
  // 【補足】選択中の Session を含むグループは自動で展開する（ただし保存はしない）。
  // 検索中は開閉状態にかかわらず常に展開表示する。
  useEffect(() => {
    if (active && containsSelection) setExpanded(true);
  }, [active, containsSelection, sessionId]);
  const open = expanded || searchActive;
  const Icon = open ? FolderOpenIcon : FolderClosedIcon;
  return (
    <div
      className={sectionStyles.section}
      data-managed-workspace={workspaceId ?? ''}
    >
      <div className={`${sectionStyles.headerRow} group/managed-workspace`}>
        <button
          type="button"
          className={sectionStyles.header}
          aria-expanded={open}
          onClick={() => {
            const next = !expanded;
            setExpanded(next);
            writeWorkspaceExpanded(storageKey, next);
          }}
        >
          <Icon size={14} strokeWidth={1.4} aria-hidden="true" />
          <span className={sectionStyles.name} title={workspaceId}>
            {label}
          </span>
        </button>
        {workspaceId &&
          (onSelectWorkspace || (onOpenArtifactLibrary && canOpenLibrary)) && (
            <div
              className={`${sidebarStyles.workspaceHeaderActions} invisible group-hover/managed-workspace:visible group-focus-within/managed-workspace:visible [@media(pointer:coarse)]:visible`}
            >
              {onOpenArtifactLibrary && canOpenLibrary && (
                <button
                  type="button"
                  className={sidebarStyles.workspaceHeaderAction}
                  aria-label={`${t('managed.artifactLibrary.title')}: ${label}`}
                  title={t('managed.artifactLibrary.title')}
                  onClick={() => onOpenArtifactLibrary(workspaceId, label)}
                >
                  <LibraryBigIcon
                    size={16}
                    strokeWidth={1.2}
                    aria-hidden="true"
                  />
                </button>
              )}
              {onSelectWorkspace && (
                <button
                  type="button"
                  className={sidebarStyles.workspaceHeaderAction}
                  disabled={!canCreate}
                  aria-label={`${t('sidebar.newTask')}: ${label}`}
                  title={t('sidebar.newTask')}
                  onClick={() => onSelectWorkspace(workspaceId)}
                >
                  <SquarePenIcon
                    size={16}
                    strokeWidth={1.2}
                    aria-hidden="true"
                  />
                </button>
              )}
            </div>
          )}
      </div>
      {open && (
        <div className={sectionStyles.sessions}>
          {sessions.map((session) => (
            <ManagedSessionNavigationRow
              key={session.sessionId}
              session={session}
              active={active && sessionId === session.sessionId}
              workspaceLabel={label}
              onSelect={() => onSelectSession(session.sessionId, workspaceId)}
              actions={renderSessionActions?.(session)}
            />
          ))}
          {!sessions.length && (
            <p className={sectionStyles.empty}>{t('sidebar.noSessions')}</p>
          )}
        </div>
      )}
    </div>
  );
}
