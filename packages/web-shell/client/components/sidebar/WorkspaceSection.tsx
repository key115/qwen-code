// 【補足】このファイルの役割: サイドバーで 1 つのワークスペース（フォルダ）分のセクションを描画するコンポーネント。
// フォルダ見出し行（展開/折りたたみ、ホバー詳細 WorkspaceDetailsTooltip、ヘッダーアクション）と、
// その配下のセッション一覧（グループ別・スケジュールタスク別・チャネル種別別、検索・ページング・ツリー表示）を担う。
// 呼び出し元: WebShellSidebar.tsx（複数ワークスペース表示時）、components/workspaces/WorkspaceHostProjects.tsx。
// セッション一覧の取得は session-catalog（useSessionCatalogQuery）経由で行い、行の描画自体は
// 呼び出し側から渡される renderSession に委ねる（単一ワークスペース表示と見た目を揃えるため）。
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonChannelsSnapshot,
  DaemonChannelTypeCatalog,
  DaemonSessionGroup,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  CalendarClockIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  Globe2Icon,
  InboxIcon,
} from 'lucide-react';
import { Empty, EmptyMedia, EmptyDescription } from '../ui/empty';
import { useI18n } from '../../i18n';
import { formatDateTime } from '../../utils/formatDateTime';
import {
  SESSION_LIST_PAGE_SIZE,
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  readWorkspaceCollapsedGroupIds,
  writeWorkspaceCollapsedGroupIds,
} from './collapsedSessionSections';
import {
  hasWorkspaceExpansionPreference,
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { sshWorkspaceLabel, workspaceLabel } from '../../utils/workspace';
import { SessionGroupSection } from './SessionGroupSection';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import {
  mergeSessionContentHits,
  sessionMatchesGitQuery,
} from './sessionSearch';
import { useSessionContentSearch } from './useSessionContentSearch';
import { measureSessionTitleScroll } from './sessionTitleScroll';
import type { SessionTreeRenderOptions } from './sessionTree';
import { useSessionTree } from './useSessionTree';
import {
  collectScheduledTaskSession,
  type ScheduledTaskSessionSection,
} from './scheduled-task-session-groups';
import { groupSessionsByChannelType } from './channelSessionGroups';
import { useWorkspaceOverview } from './useWorkspaceOverview';
import { WorkspaceDetailsTooltip } from './WorkspaceDetailsTooltip';
import {
  DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  summarizeSessions,
  type WorkspaceOverviewItem,
  type WorkspaceOverviewSnapshot,
  type WorkspaceSessionStats,
} from './workspaceOverviewModel';
import styles from './WorkspaceSection.module.css';
import sidebarStyles from './WebShellSidebar.module.css';
import { useSessionCatalogQuery } from '../../session-catalog/session-catalog-hooks';
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';

// 【補足】条件付きで CSS クラス名を連結するヘルパー（false/undefined は除外）。
function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// The cwd-qualified daemon route only accepts a workspace id or absolute path.
// A synthetic fallback workspace (daemon reports no workspaces and the
// connection has no cwd) carries a display name in `cwd`, which is neither, so
// qualifying a request with it would only ever 400.
// cwd で修飾するデーモンのルートは、ワークスペース id か絶対パスしか受け付けない。合成されたフォールバック
// ワークスペース（デーモンがワークスペースを報告せず、接続にも cwd が無い場合）は `cwd` に表示名を入れているが、
// それはどちらでもないので、それでリクエストを修飾しても常に 400 になるだけ。
// 【補足】POSIX の絶対パス（/...）、UNC パス（\\...）、Windows のドライブレター（C:\ や C:/）を絶対パスとみなす。
// App.tsx / WebShellSidebar.tsx / SessionOverviewPanel.tsx からも使われる。
export function isAbsolutePath(cwd: string): boolean {
  return (
    cwd.startsWith('/') || cwd.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(cwd)
  );
}

// 【補足】セッションの表示名。名前が無ければ「無題」ラベル、それも無ければ sessionId の先頭 8 文字。
function getSessionLabel(
  session: DaemonSessionSummary,
  untitledLabel?: string,
): string {
  const displayName = session.displayName?.trim();
  return displayName || untitledLabel || session.sessionId.slice(0, 8);
}

// 【補足】フォルダアイコン（展開中は開いたフォルダ）。リモートワークスペースなら地球儀のバッジを重ねる。
function WorkspaceFolderIcon({
  open,
  remote,
}: {
  open: boolean;
  remote: boolean;
}) {
  const Icon = open ? FolderOpenIcon : FolderClosedIcon;
  return (
    <span className={styles.folderIconWrap}>
      <Icon
        className={styles.folderIcon}
        size={14}
        strokeWidth={1.4}
        aria-hidden="true"
      />
      {remote && (
        <Globe2Icon
          className={styles.folderRemoteBadge}
          data-testid="remote-workspace-folder-icon"
          aria-hidden="true"
        />
      )}
    </span>
  );
}

// 【補足】headerActions に渡すコンテキスト（概要スナップショットと git 情報）。
export interface WorkspaceHeaderActionsContext {
  overview: WorkspaceOverviewSnapshot | undefined;
  /** Current branch from the git poll; null/undefined when not a git repo or not polled. （git のポーリングで得た現在のブランチ。git リポジトリでない、またはポーリングしていない場合は null/undefined） */
  gitBranch: string | null | undefined;
  /** Full polled git status for touch menu summary display. （タッチ用メニューの要約表示に使う、ポーリングした完全な git 状態） */
  gitStatus?: DaemonWorkspaceGitStatus | null;
}

// 【補足】props が非常に多いのは、WebShellSidebar.tsx が持つ状態（検索語・ソースフィルタ・ピン留め・
// リネーム中のセッション等）と描画関数をこのセクションに注入する設計のため。
// `?` 付きは省略可能なプロパティ（Java のオーバーロードや Optional の代わりに使われる）。
interface WorkspaceSectionProps {
  workspace: DaemonWorkspaceCapability;
  executionLabel?: string;
  /**
   * localStorage seed for the expansion/collapsed-group preferences,
   * defaulting to the workspace id. Multi-host renderers pass an
   * origin-prefixed id so two daemons hosting the same workspace id
   * never share a preference; single-host callers leave it unset and
   * keep the keys they always had.
   *
   * 日本語
   * 展開状態/グループ折りたたみ設定を保存する localStorage のキーの元になる値。既定はワークスペース id。
   * 複数ホストを描画する側は、同じワークスペース id を持つ 2 つのデーモンが設定を共有しないよう、
   * オリジンを前置した id を渡す。単一ホストの呼び出し側は未指定のままにし、従来どおりのキーを使う。
   */
  storageKey?: string;
  remote?: boolean;
  renderHeader?: (expanded: boolean) => ReactNode;
  hideHeader?: boolean;
  client: DaemonClient;
  reloadToken: number;
  untrustedLabel: string;
  readOnlyLabel: string;
  trustToOpenLabel: string;
  noSessionsLabel: string;
  loadErrorLabel: string;
  /** Shown instead of an id prefix when a session has no persisted name. （セッションに保存済みの名前が無いとき、id の先頭部分の代わりに表示するラベル） */
  untitledSessionLabel?: string;
  organizationEnabled: boolean;
  sessionCatalogRequestsEnabled?: boolean;
  sessionGroupCatalog?: DaemonSessionGroupCatalog;
  sessionLiveStateEnabled?: boolean;
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  sourceType?: string;
  channelGroupingEnabled?: boolean;
  ungroupedLabel: string;
  searchQuery?: string;
  expanded?: boolean;
  expansionRequest?: { expanded: boolean };
  temporarilyCollapsed?: boolean;
  dragHandleProps?: Pick<
    HTMLAttributes<HTMLButtonElement>,
    'draggable' | 'onDragStart' | 'onDragEnd'
  >;
  autoExpandKey?: string;
  forceAutoExpand?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  renderSessions?: boolean;
  /**
   * Render one session row. The sidebar passes its shared `renderSessionRow`
   * so per-workspace sessions match the single-workspace list exactly — same
   * type scale, hover actions (pin, archive, export, more…), and states —
   * instead of a bespoke, feature-poor row. `options.searchSnippet` carries
   * the content-search excerpt for sessions matched on message text.
   *
   * 日本語
   * セッション行を 1 つ描画する。サイドバーは共有の `renderSessionRow` を渡すので、ワークスペースごとの
   * セッションは単一ワークスペースの一覧とまったく同じ表示（文字サイズ、ホバー時のアクション（ピン留め、
   * アーカイブ、エクスポート、その他…）、状態表示）になり、機能の乏しい独自の行にはならない。
   * `options.searchSnippet` は、メッセージ本文で一致したセッションの本文検索の抜粋を運ぶ。
   */
  renderSession: (
    session: DaemonSessionSummary,
    options?: {
      searchSnippet?: string | undefined;
      tree?: SessionTreeRenderOptions;
    },
  ) => ReactNode;
  pendingSession?: {
    key: string;
    sessionId?: string;
    sourceId?: string;
    node: ReactNode;
  };
  mapSession?: (session: DaemonSessionSummary) => DaemonSessionSummary;
  showSessionDetails?: boolean;
  /**
   * Hover-revealed actions at the right edge of the folder header. Receives
   * the workspace's overview snapshot — undefined until the first fetch or
   * when the overview is disabled; the last fetched one while its consumers
   * are closed — so a menu can show counts, and the polled git branch
   * so git-only actions can be withheld from non-git workspaces.
   *
   * 日本語
   * フォルダ見出しの右端にホバーで現れるアクション。ワークスペースの概要スナップショット（初回取得前や
   * 概要が無効な場合は undefined、利用者が閉じている間は最後に取得したもの）を受け取るので、メニューに件数を
   * 表示できる。またポーリングした git ブランチも受け取るので、git 専用の操作を git でないワークスペースでは
   * 出さないようにできる。
   */
  headerActions?: (
    visible: boolean,
    context: WorkspaceHeaderActionsContext,
  ) => ReactNode;
  /**
   * Show a details popover on hover with the full path, git branch, session
   * counts and facet counts (MCP, skills, …). Off by default so embedders
   * that render their own header keep today's layout. Facets are fetched
   * only while the details or header menu is open and the workspace is trusted.
   *
   * 日本語
   * ホバー時に、フルパス・git ブランチ・セッション数・各項目の件数（MCP、スキル、…）を表示する詳細ポップオーバーを
   * 出すかどうか。独自の見出しを描画する埋め込み側が現在のレイアウトを保てるよう、既定ではオフ。
   * 項目の件数は、詳細または見出しメニューが開いていて、かつワークスペースが信頼済みの間だけ取得する。
   */
  overviewEnabled?: boolean;
  overviewItems?: readonly WorkspaceOverviewItem[];
  /** Whether the header menu is consuming workspace metadata. （見出しメニューがワークスペースのメタデータを使用中かどうか） */
  overviewMenuOpen?: boolean;
  /**
   * A header action reads the polled git branch (the worktree entry), so the
   * poll runs while the menu is open. Off when no consumer
   * of `gitBranch` is wired.
   *
   * 日本語
   * 見出しのアクションがポーリングした git ブランチ（worktree の項目）を読むので、メニューが開いている間は
   * ポーリングを実行する。`gitBranch` の利用者が接続されていなければオフ。
   */
  gitBranchWanted?: boolean;
  /**
   * Session counts for the hover popover. The primary workspace's sessions
   * are listed by the sidebar itself, so it passes them in; other workspaces
   * count their own catalog page. `null` means the parent owns the counts
   * but has no page yet (a source switch in flight): show none rather than
   * the previous source's numbers.
   *
   * 日本語
   * ホバーポップオーバー用のセッション数。プライマリワークスペースのセッションはサイドバー自身が一覧しているので
   * 親が渡し、他のワークスペースは自分のカタログページで数える。`null` は「件数は親が持つが、まだページが無い」
   * （ソース切り替えの途中）ことを意味し、前のソースの数値を出すより何も表示しない。
   */
  sessionStats?: WorkspaceSessionStats | null;
  onRenameGroup?: (group: DaemonSessionGroup, workspaceCwd: string) => void;
  onDeleteGroup?: (group: DaemonSessionGroup, workspaceCwd: string) => void;
  renameGroupLabel?: string;
  deleteGroupLabel?: string;
  groupActionsDisabled?: boolean;
  excludePinned?: boolean;
  limitSessions?: boolean;
  /**
   * The session currently being renamed in the sidebar, when this section owns
   * it. A catalog refresh can reorder rows while the editor is open; revealing
   * only the list that would truncate the edited row keeps it mounted. The
   * sidebar leaves this undefined when the Pinned section hosts the editor.
   *
   * 日本語
   * サイドバーで現在リネーム中のセッション（このセクションが持っている場合）。エディタが開いている間に
   * カタログの更新で行が並べ替わることがあるので、編集中の行が切り詰め（表示件数制限）で消えそうな一覧だけを
   * 全表示にして、行をマウントしたまま保つ。ピン留めセクションがエディタを持つ場合、サイドバーはこれを undefined にする。
   */
  editingSessionId?: string;
  /**
   * Whether the sidebar-level Pinned section renders this session. Pinned
   * rows have one owner: a pinned content-search ghost is kept in this
   * list only when the Pinned section does not carry it.
   *
   * 日本語
   * サイドバーレベルのピン留めセクションがこのセッションを描画するかどうか。ピン留め行の所有者は 1 つだけ:
   * 本文検索で見つかったピン留めの「ゴースト」は、ピン留めセクションが持っていない場合だけこの一覧に残す。
   */
  isPinnedSectionMember?: (session: DaemonSessionSummary) => boolean;
  /**
   * Open the workspace folder in the daemon host's file manager. Wired only
   * when the daemon advertises `workspace_local_open` and the client is on
   * the same machine; the hover popover's path row shows the button then.
   *
   * 日本語
   * デーモンホストのファイルマネージャーでワークスペースのフォルダを開く。デーモンが `workspace_local_open` を
   * 公開し、クライアントが同じマシン上にある場合のみ設定され、そのときホバーポップオーバーのパス行にボタンが出る。
   */
  onOpenPathLocally?: (cwd: string) => Promise<void>;
  /**
   * Open a terminal at the workspace path on the daemon host. Wired only
   * when the daemon advertises `workspace_local_terminal` and the client is
   * on the same machine.
   *
   * 日本語
   * デーモンホスト上でワークスペースのパスを開いた端末を起動する。デーモンが `workspace_local_terminal` を
   * 公開し、クライアントが同じマシン上にある場合のみ設定される。
   */
  onOpenTerminalLocally?: (cwd: string) => Promise<void>;
  /**
   * Open the working-tree Changes dialog for this workspace. When wired, the
   * hover popover's branch row becomes the trigger for that workspace's Git
   * picker; without it the row stays a plain-text summary.
   *
   * 日本語
   * このワークスペースの作業ツリーの「変更」ダイアログを開く。設定されていれば、ホバーポップオーバーのブランチ行が
   * そのワークスペースの Git ピッカーを開くトリガーになる。無ければ行はプレーンテキストの要約のまま。
   */
  onOpenGitDiff?: (workspaceCwd: string) => void;
  /** Commit entry for the same picker; the row still opens without it. （同じピッカーのコミット項目。無くても行は開ける） */
  onOpenCommit?: (workspaceCwd: string) => void;
  /** Opens the management view for a clicked overview facet in this workspace. （このワークスペースでクリックされた概要項目の管理画面を開く） */
  onOpenOverviewItem?: (
    item: WorkspaceOverviewItem,
    workspaceCwd: string,
  ) => void;
  /** Facets that render as interactive rows in the hover details popover. （ホバー詳細ポップオーバーで対話的な行として描画する項目） */
  manageableOverviewItems?: ReadonlySet<WorkspaceOverviewItem>;
  /** Touch/mobile drawer mode: renders touch-friendly group header menus. （タッチ/モバイルのドロワーモード: グループ見出しメニューをタッチ向けに描画する） */
  isTouchActions?: boolean;
  /** Propagates open state of touch group header menus to sidebar overlay guards. （タッチ用グループ見出しメニューの開閉状態を、サイドバーのオーバーレイのガードに伝える） */
  onGroupMenuOpenChange?: (open: boolean) => void;
}

export function WorkspaceSection({
  workspace,
  executionLabel,
  storageKey,
  remote = false,
  renderHeader,
  hideHeader = false,
  client,
  reloadToken,
  untrustedLabel,
  readOnlyLabel,
  trustToOpenLabel,
  noSessionsLabel,
  loadErrorLabel,
  untitledSessionLabel,
  organizationEnabled,
  sessionCatalogRequestsEnabled = true,
  sessionGroupCatalog,
  sessionLiveStateEnabled = false,
  sortBy,
  sourceType,
  channelGroupingEnabled = false,
  ungroupedLabel,
  searchQuery = '',
  expanded: controlledExpanded,
  expansionRequest,
  temporarilyCollapsed = false,
  dragHandleProps,
  autoExpandKey,
  forceAutoExpand = false,
  onExpandedChange,
  renderSessions = true,
  renderSession,
  pendingSession,
  mapSession,
  showSessionDetails = true,
  headerActions,
  overviewEnabled = false,
  overviewMenuOpen = false,
  overviewItems = DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  gitBranchWanted = false,
  sessionStats,
  onRenameGroup,
  onDeleteGroup,
  renameGroupLabel,
  deleteGroupLabel,
  groupActionsDisabled,
  excludePinned = false,
  limitSessions = true,
  editingSessionId,
  isPinnedSectionMember,
  onOpenPathLocally,
  onOpenTerminalLocally,
  onOpenGitDiff,
  onOpenCommit,
  onOpenOverviewItem,
  manageableOverviewItems,
  isTouchActions = false,
  onGroupMenuOpenChange,
}: WorkspaceSectionProps) {
  // 【補足】主な状態:
  // - available/availability: デーモンに接続できているか（切断中は API を呼ばず、エラーログも抑止する）
  // - groups / channelCatalog: セッショングループ一覧とチャネル種別カタログ
  // - internalExpanded / collapsedGroupIds: 展開状態（localStorage から初期化）
  // - visibleSessionCount: 表示中のセッション件数（「もっと見る」で増える）
  // - readOnly: プライマリ以外の未信頼ワークスペース（閲覧のみ）、disabled: 未信頼のプライマリ（セッション非表示）
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const [groups, setGroups] = useState<DaemonSessionGroup[]>([]);
  const [channelCatalog, setChannelCatalog] = useState<{
    catalog: DaemonChannelTypeCatalog;
    snapshot: DaemonChannelsSnapshot;
  }>();
  const storageId = storageKey ?? workspace.id;
  const [internalExpanded, setInternalExpanded] = useState(() =>
    readWorkspaceExpanded(storageId),
  );
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() =>
    readWorkspaceCollapsedGroupIds(storageId),
  );
  const [actionsVisible, setActionsVisible] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [visibleSessionCount, setVisibleSessionCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [gitStatus, setGitStatus] = useState<DaemonWorkspaceGitStatus>();
  const fulfilledPendingSessions = useRef(new Set<string>());
  const channelCatalogLoadRequestId = useRef(0);
  const channelCatalogFailed = useRef(false);
  const sessionPollFailed = useRef(false);
  const { t } = useI18n();
  const expanded = controlledExpanded ?? internalExpanded;
  const headerExpanded = expanded && !temporarilyCollapsed;
  const readOnly = !workspace.primary && !workspace.trusted;
  const disabled = workspace.primary && !workspace.trusted;
  const searchActive = searchQuery.trim().length > 0;

  // Uncontrolled workspace rows restore the user's last choice.
  // 非制御（親が expanded を渡さない）ワークスペース行は、ユーザーが最後に選んだ展開状態を復元する。
  useEffect(() => {
    if (controlledExpanded === undefined) {
      setInternalExpanded(readWorkspaceExpanded(storageId));
    }
  }, [controlledExpanded, storageId]);

  // 【補足】親からの一括展開/折りたたみ要求（expansionRequest）を反映し、保存もする。
  useEffect(() => {
    if (!expansionRequest || controlledExpanded !== undefined) return;
    setInternalExpanded(expansionRequest.expanded);
    setVisibleSessionCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    writeWorkspaceExpanded(storageId, expansionRequest.expanded);
  }, [expansionRequest, controlledExpanded, storageId]);

  useEffect(() => {
    // The five-row preview is scoped per source; reset the expanded count
    // when the section collapses or the source changes.
    // 5 行のプレビューはソースごとの範囲なので、セクションが折りたたまれたりソースが変わったりしたら
    // 展開済みの表示件数をリセットする。
    setVisibleSessionCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded, sourceType]);

  // The render site keys this component by workspace id, so an id change
  // always remounts and the lazy useState initializer re-reads storage.
  // 描画側はこのコンポーネントにワークスペース id を key として付けているので、id が変わると必ず再マウントされ、
  // useState の遅延初期化関数がストレージを読み直す。（そのためここでは書き込みだけを行う）
  useEffect(() => {
    writeWorkspaceCollapsedGroupIds(storageId, collapsedGroupIds);
  }, [collapsedGroupIds, storageId]);

  // 【補足】自動展開: autoExpandKey が付いていて、ユーザーの展開設定がまだ無い（または強制指定の）場合に展開する。
  useEffect(() => {
    if (
      controlledExpanded === undefined &&
      autoExpandKey &&
      (forceAutoExpand || !hasWorkspaceExpansionPreference(storageId))
    ) {
      setInternalExpanded(true);
    }
  }, [autoExpandKey, controlledExpanded, forceAutoExpand, storageId]);

  // 【補足】セッション一覧の取得:
  // 1. sessionsQuery: このワークスペースの 1 ページ目（アクティブなもの、並び順・ソース・整理ビューの指定付き）。
  // 2. useSessionCatalogQuery: 展開中または検索中のときだけ取得する。ライブ状態（push）が使えない場合は
  //    10 秒ごとにポーリングする（閲覧のみのワークスペースではポーリングしない）。
  // 3. 非表示 → 表示に変わった時や readOnly が変わった時、キャッシュ済みページがあれば再読み込みする。
  const sessionsEnabled = renderSessions && !disabled;
  const sessionsVisible = expanded || Boolean(searchQuery.trim());
  const sessionsQuery = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'qualified',
      workspaceCwd: workspace.cwd,
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
        ...(sortBy !== undefined ? { sortBy } : {}),
        ...(sourceType ? { sourceType } : {}),
        ...(organizationEnabled
          ? { view: 'organized' as const, group: 'all' }
          : {}),
      },
    }),
    [organizationEnabled, sortBy, sourceType, workspace.cwd],
  );
  const sessionsResult = useSessionCatalogQuery(client, sessionsQuery, {
    autoLoad: sessionCatalogRequestsEnabled && !sessionLiveStateEnabled,
    enabled: sessionsEnabled && sessionsVisible,
    ...(sessionCatalogRequestsEnabled &&
    sessionsVisible &&
    !readOnly &&
    !sessionLiveStateEnabled
      ? { pollIntervalMs: 10_000 }
      : {}),
  });
  const {
    page: sessionsPage,
    reload: reloadSessions,
    stale: sessionsStale,
    loading: sessionsLoading,
  } = sessionsResult;
  const sessionsActive = sessionsEnabled && sessionsVisible;
  const previousSessionsActiveRef = useRef(sessionsActive);
  const previousReadOnlyRef = useRef(readOnly);
  useEffect(() => {
    const wasActive = previousSessionsActiveRef.current;
    const wasReadOnly = previousReadOnlyRef.current;
    previousSessionsActiveRef.current = sessionsActive;
    previousReadOnlyRef.current = readOnly;
    if (
      available &&
      sessionCatalogRequestsEnabled &&
      !sessionLiveStateEnabled &&
      sessionsActive &&
      (!wasActive || wasReadOnly !== readOnly) &&
      sessionsPage &&
      !sessionsStale
    ) {
      void reloadSessions().catch(() => undefined);
    }
  }, [
    available,
    readOnly,
    reloadSessions,
    sessionCatalogRequestsEnabled,
    sessionLiveStateEnabled,
    sessionsActive,
    sessionsPage,
    sessionsStale,
  ]);
  const sessions = sessionsResult.sessions;
  const loadError =
    Boolean(sessionsResult.error) || (!available && !sessionsPage);

  // 【補足】一覧取得の失敗を、成功→失敗に変わったときだけ 1 回警告ログに出す（デーモン切断時は出さない）。
  useEffect(() => {
    if (!sessionsResult.error) {
      sessionPollFailed.current = false;
      return;
    }
    if (
      !available ||
      isDaemonUnavailableError(sessionsResult.error) ||
      sessionPollFailed.current
    )
      return;
    sessionPollFailed.current = true;
    console.warn(
      `[WorkspaceSection] session poll failed for ${workspace.cwd}:`,
      sessionsResult.error,
    );
  }, [available, sessionsResult.error, workspace.cwd]);

  // 【補足】セッショングループ一覧の読み込み。整理機能が無効、チャネル種別でまとめる表示中などでは空にする。
  // ライブ状態が有効なら親から渡された sessionGroupCatalog を使い、そうでなければ API で取得する。
  // cancelled フラグで、依存が変わった後に古い結果を反映しないようにする。
  useEffect(() => {
    if (
      !renderSessions ||
      disabled ||
      !organizationEnabled ||
      channelGroupingEnabled
    ) {
      setGroups([]);
      return;
    }
    if (!available || !sessionCatalogRequestsEnabled) return;
    if (sessionLiveStateEnabled) {
      // Live-state owns group freshness here; while its catalog is pending
      // there is no valid group data, so clear rather than render stale.
      // ここではライブ状態がグループの鮮度を管理する。そのカタログが未着の間は有効なグループデータが無いので、
      // 古いものを描画するより空にする。
      setGroups(sessionGroupCatalog?.groups ?? []);
      return;
    }
    let cancelled = false;
    void client
      .workspaceByCwd(workspace.cwd)
      .listSessionGroups()
      .then((catalog) => {
        if (!cancelled) setGroups(catalog.groups);
      })
      .catch((err: unknown) => {
        if (
          isDaemonUnavailableError(err) ||
          (availability && availability.getSnapshot() !== 'available')
        )
          return;
        console.warn('[WorkspaceSection] group catalog load failed:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [
    availability,
    available,
    channelGroupingEnabled,
    client,
    disabled,
    organizationEnabled,
    reloadToken,
    renderSessions,
    sessionCatalogRequestsEnabled,
    sessionGroupCatalog,
    sessionLiveStateEnabled,
    workspace.cwd,
  ]);

  // 【補足】チャネル種別カタログとチャネルインスタンス一覧を並行取得する（チャネル種別でまとめる表示のとき）。
  // requestId で「最後に発行したリクエストの結果だけ」を採用し、古い応答による上書きを防ぐ。
  const loadChannelCatalog = useCallback(async () => {
    if (
      !available ||
      disabled ||
      readOnly ||
      !channelGroupingEnabled ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const requestId = ++channelCatalogLoadRequestId.current;
    try {
      const workspaceClient = client.workspaceByCwd(workspace.cwd);
      const [catalog, snapshot] = await Promise.all([
        workspaceClient.workspaceChannelTypes(),
        workspaceClient.workspaceChannels(),
      ]);
      if (requestId === channelCatalogLoadRequestId.current) {
        channelCatalogFailed.current = false;
        setChannelCatalog({ catalog, snapshot });
      }
    } catch (err) {
      // Keep the last known catalog across a transient failure; the next
      // poll tick retries.
      // 一時的な失敗では最後に取得できたカタログを保持する。次のポーリングで再試行される。
      if (
        isDaemonUnavailableError(err) ||
        (availability && availability.getSnapshot() !== 'available') ||
        channelCatalogFailed.current
      )
        return;
      channelCatalogFailed.current = true;
      console.warn('[WorkspaceSection] channel catalog load failed:', err);
    }
  }, [
    availability,
    available,
    channelGroupingEnabled,
    client,
    disabled,
    readOnly,
    workspace.cwd,
  ]);

  useEffect(() => {
    if (!renderSessions || disabled || readOnly || !channelGroupingEnabled) {
      channelCatalogLoadRequestId.current += 1;
      setChannelCatalog(undefined);
      return;
    }
    if (!available || (!expanded && !searchActive)) return;
    void loadChannelCatalog();
    // The catalog rides its own tick so instances added or removed while a
    // section is expanded reach the grouping logic without a collapse cycle.
    // カタログは独自の周期で更新するので、セクションを展開している間にインスタンスが追加・削除されても、
    // 一度折りたたんで開き直さなくてもグループ化処理に反映される。
    // 【補足】タブが非表示（document.visibilityState が hidden）の間は取得しない。
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadChannelCatalog();
    }, 10_000);
    return () => clearInterval(timer);
  }, [
    available,
    channelGroupingEnabled,
    disabled,
    expanded,
    loadChannelCatalog,
    readOnly,
    reloadToken,
    renderSessions,
    searchActive,
  ]);

  // Undefined when `cwd` is not a real path (synthetic fallback workspace), so
  // the poll — which qualifies the route with the cwd — is skipped entirely.
  // `cwd` が実在のパスでない（合成されたフォールバックワークスペース）場合は undefined になり、
  // cwd でルートを修飾するポーリング自体を完全にスキップする。
  const gitPollCwd = isAbsolutePath(workspace.cwd) ? workspace.cwd : undefined;
  // 【補足】git 状態は、詳細ポップオーバーが開いているか、ブランチを必要とする見出しメニューが開いている間だけ取得する。
  const gitStatusEnabled =
    (overviewEnabled && detailsOpen) || (gitBranchWanted && overviewMenuOpen);

  // Log a poll failure only on the success→failure transition, not on every
  // 60s/focus tick, so an unreachable workspace doesn't spam a long-lived tab.
  // ポーリング失敗のログは成功→失敗への遷移時だけ出し、60 秒ごと/フォーカスごとには出さない。
  // 到達できないワークスペースが、長時間開いたタブのログを埋め尽くさないようにするため。
  const gitPollFailed = useRef(false);
  const gitPollGeneration = useRef(0);
  // In-flight reads are discarded only when the poll target changes. A
  // consumer closing keeps the read alive so its snapshot is retained for the
  // next open instead of being thrown away mid-flight.
  // 実行中の読み込みは、ポーリング対象が変わったときだけ破棄する。利用者が閉じても読み込みは継続し、
  // そのスナップショットは途中で捨てられずに次回開いたときのために保持される。
  // 【補足】gitPollGeneration は世代番号で、新しい読み込みを始めるたびに増やし、古い世代の結果を無視する。
  const gitPollTargetRef = useRef<
    | {
        client: DaemonClient;
        cwd: string | undefined;
        trusted: boolean;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    gitPollTargetRef.current = {
      client,
      cwd: gitPollCwd,
      trusted: workspace.trusted,
    };
  }, [client, gitPollCwd, workspace.trusted]);
  const loadGitStatus = useCallback(async () => {
    if (
      !available ||
      !gitStatusEnabled ||
      !workspace.trusted ||
      !gitPollCwd ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const generation = ++gitPollGeneration.current;
    const target = { client, cwd: gitPollCwd, trusted: workspace.trusted };
    const isCurrent = () => {
      const latest = gitPollTargetRef.current;
      return (
        generation === gitPollGeneration.current &&
        latest?.client === target.client &&
        latest?.cwd === target.cwd &&
        latest?.trusted === target.trusted
      );
    };
    try {
      // wait: the hover summary shows the enriched counters and has no SSE
      // fill-in path, so it keeps the blocking semantics instead of the
      // composer's last-known fast path.
      // wait: ホバーの要約は詳細なカウンターを表示し、SSE で後から埋める経路を持たないので、
      // 入力欄（composer）側が使う「最後に分かっている値を即返す」高速経路ではなく、ブロッキングの動作を維持する。
      const status = await client
        .workspaceByCwd(gitPollCwd)
        .workspaceGit({ wait: true });
      if (!isCurrent()) return;
      gitPollFailed.current = false;
      setGitStatus(status);
    } catch (err) {
      if (
        !isCurrent() ||
        isDaemonUnavailableError(err) ||
        (availability && availability.getSnapshot() !== 'available')
      )
        return;
      // Keep the last known status on a transient failure so a brief network
      // or daemon blip doesn't blank the summary for a whole poll interval; log
      // only on the success→failure transition.
      // 一時的な失敗では最後に分かっている状態を保持し、ネットワークやデーモンの一瞬の不調で
      // ポーリング間隔の間ずっと要約が空になるのを防ぐ。ログは成功→失敗への遷移時だけ出す。
      if (!gitPollFailed.current) {
        console.warn('[WorkspaceSection] git status poll failed:', err);
        gitPollFailed.current = true;
      }
    }
  }, [
    availability,
    available,
    client,
    gitPollCwd,
    gitStatusEnabled,
    workspace.trusted,
  ]);

  // Poll only while the hover summary or a Git-dependent menu is visible.
  // ホバーの要約、または Git に依存するメニューが表示されている間だけポーリングする。
  // 【補足】すぐに 1 回読み込み、以後はウィンドウのフォーカス時と 60 秒ごと（タブが表示中のときのみ）に再取得する。
  useEffect(() => {
    if (!workspace.trusted || !gitPollCwd) {
      setGitStatus(undefined);
      return;
    }
    if (!available || !gitStatusEnabled) return;
    void loadGitStatus();
    const onFocus = () => void loadGitStatus();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadGitStatus();
    }, 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [
    available,
    gitPollCwd,
    gitStatusEnabled,
    loadGitStatus,
    reloadToken,
    workspace.trusted,
  ]);

  // The hover details popover under the default header and the header
  // actions (the menu's live counts) are the snapshot's consumers; a custom
  // header without wired actions fetches nothing.
  // スナップショットの利用者は、既定の見出しの下に出るホバー詳細ポップオーバーと、見出しのアクション
  // （メニューのライブ件数）。アクションが接続されていない独自の見出しでは何も取得しない。
  const overviewConsumed =
    overviewEnabled &&
    !disabled &&
    ((!renderHeader && detailsOpen) ||
      (Boolean(headerActions) && overviewMenuOpen));
  const { overview } = useWorkspaceOverview(client, gitPollCwd, {
    enabled: overviewConsumed && workspace.trusted,
    items: overviewItems,
    reloadToken,
  });
  // Keep the last snapshot while consumers are closed so reopening can show
  // counts before the fresh read completes.
  // 利用者が閉じている間も最後のスナップショットを保持し、開き直したときに新しい読み込みの完了前でも件数を表示できるようにする。
  const [retainedOverview, setRetainedOverview] =
    useState<WorkspaceOverviewSnapshot>();
  useEffect(() => {
    if (overview) setRetainedOverview(overview);
  }, [overview]);
  // 【補足】ホバー詳細に出すセッション数。親から渡されたものを優先し、無ければ自分のカタログページから集計する。
  const liveStats = useMemo<WorkspaceSessionStats | undefined>(() => {
    if (!overviewEnabled) return undefined;
    if (sessionStats) return sessionStats;
    if (!sessionsEnabled || sessionsPage === undefined) return undefined;
    return summarizeSessions(
      sessions,
      // Either more pages follow, or the daemon capped its scan and marked
      // the page a lower bound.
      // 後続ページがある、またはデーモンが走査を打ち切ってページを下限値として印付けした場合（= 「+」表示）。
      Boolean(sessionsResult.nextCursor) || sessionsResult.truncated === true,
    );
  }, [
    overviewEnabled,
    sessionStats,
    sessions,
    sessionsEnabled,
    sessionsPage,
    sessionsResult.nextCursor,
    sessionsResult.truncated,
  ]);
  // Collapsing a row disables its catalog query, so keep the last counts the
  // row computed: the hover popover keeps telling how busy the workspace is
  // without paying for a subscription it no longer lists. While the query is
  // active
  // a missing page is a fetch in progress (a source switch swapped the query
  // key), and stale counts above an empty list would mislead — show none.
  // The retained value is tagged with the source it was computed for: a
  // global source switch while the row is collapsed must not keep showing
  // the previous source's numbers.
  // 行を折りたたむとカタログのクエリが無効になるので、行が最後に計算した件数を保持する。こうすると、
  // もう一覧していない購読のコストを払わずに、ホバーポップオーバーでワークスペースの忙しさを伝え続けられる。
  // クエリが有効な間にページが無いのは取得中（ソース切り替えでクエリキーが変わった）であり、空の一覧の上に
  // 古い件数を出すと誤解を招くので、何も表示しない。保持する値には計算したときのソースを付けておく:
  // 行が折りたたまれている間に全体のソースが切り替わっても、前のソースの数値を出し続けてはならない。
  const [retained, setRetained] = useState<{
    stats: WorkspaceSessionStats;
    sourceType: string | undefined;
  }>();
  useEffect(() => {
    if (liveStats) setRetained({ stats: liveStats, sourceType });
  }, [liveStats, sourceType]);
  const retainedStats =
    retained && retained.sourceType === sourceType ? retained.stats : undefined;
  const stats =
    overviewEnabled && sessionStats !== null
      ? (liveStats ?? (sessionsActive ? undefined : retainedStats))
      : undefined;

  // Order-insensitive membership key: poll-driven catalog updates change
  // it only when the session-id set actually changes, so externally
  // deleted/archived sessions invalidate content-search hits the same way
  // local-handler token bumps do (without re-firing on every poll tick).
  // 順序に依存しないメンバー構成キー: ポーリングによるカタログ更新では、セッション id の集合が実際に変わったときだけ
  // 変化する。そのため、外部で削除/アーカイブされたセッションも、ローカルのハンドラがトークンを進めた場合と同じように
  // 本文検索のヒットを無効化できる（ポーリングのたびに再実行することはない）。
  const sessionMembershipKey = useMemo(
    () =>
      sessions
        .map((session) => session.sessionId)
        .sort()
        .join('|'),
    [sessions],
  );
  const pendingSessionMatched = Boolean(
    pendingSession &&
      sessions.some(
        (session) =>
          (pendingSession.sessionId !== undefined &&
            session.sessionId === pendingSession.sessionId) ||
          (pendingSession.sourceId !== undefined &&
            session.sourceId === pendingSession.sourceId),
      ),
  );
  // 【補足】pendingSession は作成直後でまだカタログに現れていない仮のセッション行。カタログに現れたら
  // 「実体化済み」として記録し、仮の行を二重表示しないようにする（後段の描画で参照）。
  useEffect(() => {
    if (!pendingSession) fulfilledPendingSessions.current.clear();
    else if (pendingSessionMatched)
      fulfilledPendingSessions.current.add(pendingSession.key);
  }, [pendingSession, pendingSessionMatched]);
  const contentSearchHits = useSessionContentSearch(
    sessionsEnabled ? client : undefined,
    workspace.cwd,
    searchQuery,
    `${reloadToken}:${sessionMembershipKey}`,
  );
  // 【補足】検索フィルタ: mapSession（楽観的なピン留め等の上書き）を適用した上で、表示名・id・git 情報で
  // ローカル一致を取り、デーモンの本文検索ヒットをマージする。検索語が空なら全件。
  const searchedSessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const scoped = sessions.map((session) => mapSession?.(session) ?? session);
    if (!query) return scoped;
    const localMatches = scoped.filter((session) => {
      const label = (session.displayName || '').toLowerCase();
      return (
        label.includes(query) ||
        session.sessionId.toLowerCase().includes(query) ||
        sessionMatchesGitQuery(session, query)
      );
    });
    // Merge daemon transcript-content hits into the local fast-path
    // matches (shared with WebShellSidebar's copy — see sessionSearch).
    // デーモンのトランスクリプト本文検索のヒットを、ローカルの高速経路の一致結果にマージする
    // （WebShellSidebar 側と共通の処理。sessionSearch を参照）。
    return mergeSessionContentHits(
      scoped,
      localMatches,
      contentSearchHits,
      sourceType,
      mapSession,
    );
  }, [contentSearchHits, mapSession, searchQuery, sessions, sourceType]);
  const renderSessionWithSnippet = (
    session: DaemonSessionSummary,
    tree?: SessionTreeRenderOptions,
  ) =>
    renderSession(session, {
      // Explicit options override renderSessionRow's guarded default, so
      // gate the lookup on an active query the same way.
      // 明示的に渡したオプションは renderSessionRow 側のガード付き既定値を上書きするので、
      // 同じように検索中のときだけ抜粋を引く。
      searchSnippet: searchQuery.trim()
        ? contentSearchHits.get(session.sessionId)?.snippet
        : undefined,
      ...(tree ? { tree } : {}),
    });
  const visibleSessions = useMemo(() => {
    if (!excludePinned) return searchedSessions;
    // A pinned content-search hit the loaded catalog doesn't carry must
    // stay visible: loaded pinned rows render via their Pinned section /
    // group buckets, but that path never sees ghost hits (R2-2). Unless
    // the Pinned section DOES carry it — pinned rows have one owner (R4-1).
    // 読み込み済みカタログに含まれない、ピン留めされた本文検索ヒットは表示し続けなければならない: 読み込み済みの
    // ピン留め行はピン留めセクションやグループ経由で描画されるが、その経路はゴーストのヒットを決して見ないため（R2-2）。
    // ただしピン留めセクションがそれを持っている場合は除く — ピン留め行の所有者は 1 つだけ（R4-1）。
    // 【補足】excludePinned はピン留め行をサイドバー上部のピン留めセクションに移すための指定。
    const catalogIds = new Set(sessions.map((session) => session.sessionId));
    return searchedSessions.filter(
      (session) =>
        !session.isPinned ||
        (contentSearchHits.has(session.sessionId) &&
          !catalogIds.has(session.sessionId) &&
          !isPinnedSectionMember?.(session)),
    );
  }, [
    contentSearchHits,
    excludePinned,
    isPinnedSectionMember,
    searchedSessions,
    sessions,
  ]);
  // Same rule the sidebar applies to its own catalog: an open rename keeps
  // its row mounted when a refresh reorders other sessions ahead of it. The
  // shared index test is measured in whichever sequence the caller slices:
  // group sections pass the raw catalog against the fixed preview bound (their
  // expansion count lives inside SessionGroupSection), while the flat list
  // passes rendered tree rows against its live visible count below.
  // サイドバーが自分のカタログに適用するのと同じ規則: リネーム中の行は、更新で他のセッションがその前に
  // 並べ替わってもマウントされたままにする。共通のインデックス判定は、呼び出し側が切り出す順序の中で測る:
  // グループセクションは生のカタログと固定のプレビュー上限を比べ（展開件数は SessionGroupSection 内部にある）、
  // フラットな一覧は描画されるツリー行と下の現在の表示件数を比べる。
  const editingIndexBeyond = (index: number, bound: number): boolean =>
    editingSessionId !== undefined && index >= bound;
  const revealsEditingSession = (
    items: readonly DaemonSessionSummary[],
  ): boolean =>
    editingIndexBeyond(
      items.findIndex((session) => session.sessionId === editingSessionId),
      SIDEBAR_SESSION_PREVIEW_LIMIT,
    );

  // 【補足】派生セッション（子）を親の下に表示するツリー。buildSessionTreeRows は行データと描画済みノードを両方返す。
  const sessionTree = useSessionTree(storageId, searchedSessions, searchActive);
  const buildSessionTreeRows = (
    treeSessions: readonly DaemonSessionSummary[],
  ) => {
    const rows = sessionTree.buildRows(treeSessions);
    return {
      rows,
      nodes: rows.map((row) => (
        <Fragment key={row.session.sessionId}>
          {renderSessionWithSnippet(
            row.session,
            sessionTree.renderOptions(row),
          )}
        </Fragment>
      )),
    };
  };
  // 【補足】未信頼（閲覧のみ）ワークスペース用の簡素な行。操作は一切できず、「信頼すると開ける」旨を読み上げる。
  const renderReadOnlySessionRow = (session: DaemonSessionSummary) => {
    const label = getSessionLabel(session, untitledSessionLabel);
    // The body text stays the label; the id lives in the accessible name so
    // two untitled rows are not announced identically.
    // 本文テキストはラベルのままにし、id はアクセシブルネームに含める。こうすると、無題の行が 2 つあっても
    // 同じ読み上げにならない。
    const accessibleLabel = session.displayName?.trim()
      ? `${label}. ${trustToOpenLabel}`
      : `${label} (${session.sessionId.slice(0, 8)}). ${trustToOpenLabel}`;
    const stamp = session.updatedAt || session.createdAt;
    const row = (
      <div
        key={session.sessionId}
        className={styles.sessionItemReadOnly}
        role="note"
        aria-label={accessibleLabel}
        onMouseEnter={(event) => measureSessionTitleScroll(event.currentTarget)}
      >
        <span className={styles.sessionName} data-web-shell-session-title>
          <span className={styles.sessionNameInner}>{label}</span>
        </span>
      </div>
    );
    return showSessionDetails ? (
      <SessionDetailsTooltip
        key={session.sessionId}
        session={session}
        label={label}
        time={stamp ? formatDateTime(stamp) : ''}
        completedUnread={false}
        readOnly
      >
        {row}
      </SessionDetailsTooltip>
    ) : (
      row
    );
  };
  // Untrusted secondary workspaces render their own read-only rows, which have
  // no hover actions and no chevron, so they keep the flat list.
  // 未信頼のセカンダリワークスペースは、ホバーアクションも展開矢印も無い独自の閲覧専用行を描画するので、
  // フラットな一覧のままにする。
  const directTreeRows = readOnly
    ? visibleSessions.map((session) => ({
        session,
        depth: 0 as const,
        childCount: 0,
        expanded: false,
      }))
    : sessionTree.buildRows(visibleSessions);
  // Measure the edited row in the rendered tree-row sequence (the one actually
  // sliced), not the raw catalog: collapsed parents hide their children, so a
  // raw-array index diverges from the rendered row count.
  // 編集中の行の位置は、生のカタログではなく描画されるツリー行の並び（実際に切り出す方）で測る:
  // 折りたたまれた親は子を隠すので、生の配列のインデックスは描画される行数とずれる。
  const editingRowBeyondBound = editingIndexBeyond(
    directTreeRows.findIndex(
      (row) => row.session.sessionId === editingSessionId,
    ),
    visibleSessionCount,
  );
  // 【補足】表示件数の制限: 検索中・制限なし指定・編集中の行が範囲外・件数が上限以下のときは全行、
  // それ以外は visibleSessionCount 件までに切り詰める。
  const directSessions =
    searchActive ||
    !limitSessions ||
    editingRowBeyondBound ||
    directTreeRows.length <= visibleSessionCount
      ? directTreeRows
      : directTreeRows.slice(0, visibleSessionCount);

  const groupedSessions = useMemo(() => {
    // The grouped branch has no trust gate of its own; untrusted secondary
    // workspaces keep the flat branch's read-only "trust to open" rows.
    // グループ表示の分岐には独自の信頼チェックが無い。未信頼のセカンダリワークスペースは、
    // フラット表示側の閲覧専用の「信頼すると開ける」行のままにする。
    // 【補足】振り分け順: 1) セッショングループ 2) スケジュールタスクのセクション 3) どちらにも属さないもの（ungrouped）。
    // グループもスケジュールタスクも無ければ null を返し、フラットな一覧で描画する。
    if (channelGroupingEnabled || readOnly) return null;
    const assigned = new Set<string>();
    const sections = organizationEnabled
      ? groups.map((group) => {
          // Group sections derive from the search-filtered list, not the
          // pinned-filtered one: pinned members are lifted into the Pinned
          // section, but dropping them here rendered a group whose members are
          // all pinned as `· 0`, indistinguishable from lost memberships
          // (#10391).
          // グループセクションは、ピン留め除外後の一覧ではなく検索で絞り込んだ一覧から作る: ピン留めのメンバーは
          // ピン留めセクションに持ち上げられるが、ここで除外すると、全メンバーがピン留めされたグループが `· 0` と
          // 表示され、メンバーシップが失われた状態と区別できなくなっていた（#10391）。
          const items = searchedSessions.filter(
            (session) => session.groupId === group.id,
          );
          items.forEach((session) => assigned.add(session.sessionId));
          return { group, sessions: items };
        })
      : [];
    const scheduledSections = new Map<string, ScheduledTaskSessionSection>();
    for (const session of searchedSessions) {
      if (assigned.has(session.sessionId)) continue;
      if (collectScheduledTaskSession(scheduledSections, session)) {
        assigned.add(session.sessionId);
      }
    }
    if (sections.length === 0 && scheduledSections.size === 0) return null;
    return {
      sections,
      scheduledSections: [...scheduledSections.values()],
      // Pinned sessions without a group stay Pinned-section-only; they never
      // spill into Ungrouped.
      // グループに属さないピン留めセッションはピン留めセクションにだけ表示し、「グループなし」には決して溢れさせない。
      ungrouped: visibleSessions.filter(
        (session) => !assigned.has(session.sessionId),
      ),
    };
  }, [
    channelGroupingEnabled,
    groups,
    organizationEnabled,
    readOnly,
    searchedSessions,
    visibleSessions,
  ]);

  const ungroupedTree = groupedSessions
    ? buildSessionTreeRows(groupedSessions.ungrouped)
    : undefined;

  // 【補足】チャネル種別でまとめる表示（ソースフィルタが 'channel' のとき）。カタログ取得前は null。
  const channelSessionGroups = useMemo(
    () =>
      channelGroupingEnabled && channelCatalog
        ? groupSessionsByChannelType(
            visibleSessions,
            channelCatalog.catalog,
            channelCatalog.snapshot.instances,
            t('sidebar.channelType.other'),
          )
        : null,
    [channelCatalog, channelGroupingEnabled, t, visibleSessions],
  );

  // 【補足】見出しクリックで展開/折りたたみを切り替える。非制御の場合だけ localStorage に保存し、親にも通知する。
  const toggleExpanded = () => {
    if (disabled) return;
    const nextExpanded = !expanded;
    setInternalExpanded(nextExpanded);
    if (controlledExpanded === undefined) {
      writeWorkspaceExpanded(storageId, nextExpanded);
    }
    onExpandedChange?.(nextExpanded);
  };

  // 【補足】フォルダ見出し行。ホバー/フォーカス中だけ右端のアクションを表示する（actionsVisible）。
  const headerRow = (
    <div
      className={cx(styles.headerRow, disabled && styles.headerDisabled)}
      onClick={(event) => {
        if (event.target === event.currentTarget) toggleExpanded();
      }}
      onMouseEnter={() => setActionsVisible(true)}
      onMouseLeave={() => setActionsVisible(false)}
      onFocus={() => setActionsVisible(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setActionsVisible(false);
        }
      }}
    >
      <button
        className={styles.header}
        type="button"
        disabled={disabled}
        aria-expanded={headerExpanded}
        onClick={toggleExpanded}
        {...dragHandleProps}
      >
        {renderHeader ? (
          renderHeader(headerExpanded)
        ) : (
          <>
            <span
              className={cx(
                styles.chevron,
                headerExpanded && styles.chevronOpen,
              )}
            >
              <WorkspaceFolderIcon
                open={headerExpanded}
                remote={remote || !!workspace.ssh}
              />
            </span>
            <span className={styles.headerContent}>
              <span
                className={styles.name}
                title={
                  workspace.ssh
                    ? sshWorkspaceLabel(workspace.ssh)
                    : workspace.cwd
                }
              >
                {workspaceLabel(workspace)}
              </span>
              {executionLabel && (
                <span className={styles.badge}>{executionLabel}</span>
              )}
            </span>
            {!workspace.trusted && (
              <span className={styles.badge}>{untrustedLabel}</span>
            )}
            {readOnly && <span className={styles.badge}>{readOnlyLabel}</span>}
          </>
        )}
      </button>
      {headerActions?.(actionsVisible, {
        overview: overview ?? retainedOverview,
        gitBranch: gitStatus?.branch,
        gitStatus,
      })}
    </div>
  );
  // 【補足】描画構造:
  // 1. 見出し行（概要が有効なら WorkspaceDetailsTooltip で包んでホバー詳細を付ける）。ローカルで開く操作や
  //    Git 操作は、信頼済み・実パスあり・SSH でないワークスペースにだけ渡す。
  // 2. 展開中または検索中ならセッション一覧を描画する。表示の優先順位:
  //    a) 作成中の仮セッション行（まだカタログに現れていない場合）
  //    b) 読み込みエラー → c) 空表示（取得中は出さない）→ d) チャネル種別ごとのセクション →
  //    e) グループ・スケジュールタスク・グループなしのセクション → f) フラットな一覧＋「もっと見る」ボタン
  // temporarilyCollapsed のときは DOM を残したまま display:none で隠す（状態を失わないため）。
  return (
    <div className={styles.section}>
      {hideHeader ? null : overviewEnabled && !renderHeader && !disabled ? (
        <WorkspaceDetailsTooltip
          label={workspaceLabel(workspace)}
          cwd={workspace.ssh ? sshWorkspaceLabel(workspace.ssh) : gitPollCwd}
          branch={gitStatus?.branch}
          gitStatus={gitStatus}
          sessions={stats}
          overview={overview ?? retainedOverview}
          items={overviewItems}
          gitActions={
            // Untrusted workspaces have no git runtime, and a synthetic
            // fallback has no real cwd to scope the picker's routes with.
            // 未信頼のワークスペースには git のランタイムが無く、合成されたフォールバックにはピッカーのルートを
            // 限定するための実際の cwd が無い。
            onOpenGitDiff && workspace.trusted && gitPollCwd && !workspace.ssh
              ? {
                  workspaceCwd: workspace.cwd,
                  onOpenDiff: () => onOpenGitDiff(workspace.cwd),
                  onOpenCommit: onOpenCommit
                    ? () => onOpenCommit(workspace.cwd)
                    : undefined,
                  onStatusRefreshed: setGitStatus,
                  onBranchChanged: () => void loadGitStatus(),
                }
              : undefined
          }
          onOpenChange={setDetailsOpen}
          onOpenPathLocally={
            onOpenPathLocally &&
            gitPollCwd &&
            workspace.trusted &&
            !workspace.ssh
              ? () => onOpenPathLocally(workspace.cwd)
              : undefined
          }
          onOpenTerminalLocally={
            onOpenTerminalLocally &&
            gitPollCwd &&
            workspace.trusted &&
            !workspace.ssh
              ? () => onOpenTerminalLocally(workspace.cwd)
              : undefined
          }
          onOpenOverviewItem={
            onOpenOverviewItem &&
            gitPollCwd &&
            workspace.trusted &&
            !workspace.ssh
              ? (item) => onOpenOverviewItem(item, workspace.cwd)
              : undefined
          }
          manageableItems={manageableOverviewItems}
        >
          {headerRow}
        </WorkspaceDetailsTooltip>
      ) : (
        headerRow
      )}
      {renderSessions &&
        (expanded || Boolean(searchQuery.trim())) &&
        !disabled && (
          <div
            className={styles.sessions}
            style={temporarilyCollapsed ? { display: 'none' } : undefined}
          >
            {pendingSession &&
            !pendingSessionMatched &&
            !fulfilledPendingSessions.current.has(pendingSession.key)
              ? pendingSession.node
              : null}
            {loadError ? (
              <div className={styles.error} role="status">
                {loadErrorLabel}
              </div>
            ) : visibleSessions.length === 0 &&
              // Group sections keep pinned members even when the
              // pinned-filtered list is empty, so only show the empty label
              // when the grouped view has nothing to render either.
              // グループセクションは、ピン留め除外後の一覧が空でもピン留めのメンバーを保持するので、
              // グループ表示にも描画するものが無い場合にだけ「セッションなし」を表示する。
              !(
                groupedSessions &&
                (groupedSessions.sections.some(
                  (section) => section.sessions.length > 0,
                ) ||
                  groupedSessions.scheduledSections.some(
                    (section) => section.sessions.length > 0,
                  ))
              ) ? (
              // A source switch swaps the query key; until the new source's
              // page settles there is no data yet, so the "no sessions" notice
              // would flash for a whole fetch round-trip.
              // ソースの切り替えはクエリキーを入れ替える。新しいソースのページが確定するまではデータが無いので、
              // そのままだと取得の往復の間ずっと「セッションなし」の表示がちらついてしまう。
              pendingSession ||
              (sessionsLoading &&
                sessionsPage === undefined) ? null : hideHeader ? (
                <Empty className="gap-2 py-8">
                  <EmptyMedia className="mb-0 text-muted-foreground/40">
                    <InboxIcon size={40} strokeWidth={1} aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyDescription className="text-xs">
                    {noSessionsLabel}
                  </EmptyDescription>
                </Empty>
              ) : (
                <div className={styles.empty}>{noSessionsLabel}</div>
              )
            ) : channelSessionGroups ? (
              <>
                {channelSessionGroups.map((group) => {
                  const tree = buildSessionTreeRows(group.sessions);
                  return (
                    <SessionGroupSection
                      id={group.id}
                      key={group.id}
                      label={group.label}
                      count={tree.rows.length}
                      limitSessions={
                        limitSessions &&
                        !searchActive &&
                        !revealsEditingSession(group.sessions)
                      }
                      expanded={!collapsedGroupIds.has(group.id)}
                      onToggle={() => {
                        setCollapsedGroupIds((current) => {
                          const next = new Set(current);
                          if (next.has(group.id)) next.delete(group.id);
                          else next.add(group.id);
                          return next;
                        });
                      }}
                    >
                      {tree.nodes}
                    </SessionGroupSection>
                  );
                })}
              </>
            ) : groupedSessions && !channelGroupingEnabled ? (
              <>
                {groupedSessions.sections.map(({ group, sessions }) => {
                  const tree = buildSessionTreeRows(sessions);
                  return (
                    <SessionGroupSection
                      id={`group:${group.id}`}
                      key={`${group.id}:${sourceType ?? ''}`}
                      label={group.name}
                      count={tree.rows.length}
                      limitSessions={
                        limitSessions &&
                        !searchActive &&
                        !revealsEditingSession(sessions)
                      }
                      color={group.color}
                      expanded={!collapsedGroupIds.has(group.id)}
                      onToggle={() => {
                        setCollapsedGroupIds((current) => {
                          const next = new Set(current);
                          if (next.has(group.id)) next.delete(group.id);
                          else next.add(group.id);
                          return next;
                        });
                      }}
                      onRename={
                        onRenameGroup
                          ? () => onRenameGroup(group, workspace.cwd)
                          : undefined
                      }
                      onDelete={
                        onDeleteGroup
                          ? () => onDeleteGroup(group, workspace.cwd)
                          : undefined
                      }
                      renameLabel={renameGroupLabel}
                      deleteLabel={deleteGroupLabel}
                      actionsDisabled={groupActionsDisabled}
                      isTouchActions={isTouchActions}
                      onMenuOpenChange={onGroupMenuOpenChange}
                    >
                      {tree.nodes}
                    </SessionGroupSection>
                  );
                })}
                {groupedSessions.scheduledSections.map((section) => (
                  <SessionGroupSection
                    id={section.id}
                    key={`${section.id}:${sourceType ?? ''}`}
                    label={section.label}
                    count={section.sessions.length}
                    limitSessions={
                      limitSessions &&
                      !searchActive &&
                      !revealsEditingSession(section.sessions)
                    }
                    icon={
                      <CalendarClockIcon data-web-shell-scheduled-task-group />
                    }
                    expanded={!collapsedGroupIds.has(section.id)}
                    onToggle={() => {
                      setCollapsedGroupIds((current) => {
                        const next = new Set(current);
                        if (next.has(section.id)) next.delete(section.id);
                        else next.add(section.id);
                        return next;
                      });
                    }}
                  >
                    {section.sessions.map((session) => renderSession(session))}
                  </SessionGroupSection>
                ))}
                {groupedSessions.ungrouped.length > 0 && ungroupedTree && (
                  <SessionGroupSection
                    key={`ungrouped:${sourceType ?? ''}`}
                    id="ungrouped"
                    label={ungroupedLabel}
                    count={ungroupedTree.rows.length}
                    limitSessions={
                      limitSessions &&
                      !searchActive &&
                      !revealsEditingSession(groupedSessions.ungrouped)
                    }
                    expanded={!collapsedGroupIds.has('ungrouped')}
                    onToggle={() => {
                      setCollapsedGroupIds((current) => {
                        const next = new Set(current);
                        if (next.has('ungrouped')) next.delete('ungrouped');
                        else next.add('ungrouped');
                        return next;
                      });
                    }}
                  >
                    {ungroupedTree.nodes}
                  </SessionGroupSection>
                )}
              </>
            ) : (
              <>
                {directSessions.map((row) => {
                  if (readOnly) return renderReadOnlySessionRow(row.session);
                  return (
                    <Fragment key={row.session.sessionId}>
                      {renderSessionWithSnippet(
                        row.session,
                        sessionTree.renderOptions(row),
                      )}
                    </Fragment>
                  );
                })}
                {limitSessions &&
                  !searchActive &&
                  !editingRowBeyondBound &&
                  directTreeRows.length > visibleSessionCount && (
                    <button
                      type="button"
                      className={sidebarStyles.showAllSessions}
                      onClick={() =>
                        setVisibleSessionCount(
                          (count) => count + SIDEBAR_SESSION_EXPAND_STEP,
                        )
                      }
                    >
                      {t('sidebar.showMoreSessions', {
                        count: Math.min(
                          SIDEBAR_SESSION_EXPAND_STEP,
                          directTreeRows.length - visibleSessionCount,
                        ),
                      })}
                    </button>
                  )}
              </>
            )}
          </div>
        )}
    </div>
  );
}
