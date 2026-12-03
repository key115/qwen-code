import { useContext, useEffect, useMemo } from 'react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { Folder, PinIcon, Server } from 'lucide-react';
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { WorkspaceMenu } from '../sidebar/WorkspaceMenu';
import { useWorkspaceRemoval } from './useWorkspaceRemoval';
import { WorkspaceRemovalDialog } from './WorkspaceRemovalDialog';
import {
  getHostClient,
  useFanoutOrigins,
  useHostCapabilities,
} from '../../config/host-fanout';
import {
  WorkspaceHostsEnabled,
  openHostedWorkspace,
  rememberWorkspaceHost,
  useWorkspaceHosts,
  type WorkspaceHost,
} from '../../config/workspace-hosts';
import { useI18n } from '../../i18n';
import { measureSessionTitleScroll } from '../sidebar/sessionTitleScroll';
import { WorkspaceSection } from '../sidebar/WorkspaceSection';
import { readSessionSort } from '../sidebar/SessionSortMenu';
import sectionStyles from '../sidebar/WorkspaceSection.module.css';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import { HostLabel } from './HostLabel';
import { useDaemonAvailability } from '../../daemon/availability-context.js';

// 【補足】このファイルの役割: サイドバーで「ホスト（daemon）ごとのプロジェクト一覧」を描画する。
// 複数の daemon（ページ自身のオリジン＝ローカル、保存済みホスト、リモート接続）に対して
// ファンアウト（fan-out: 同じ問い合わせを複数ホストへ並行して送る）し、フォーカス中以外の
// ホストのワークスペースとセッションを読み取り専用に近い形で一覧表示する。
// - WorkspaceHostHeading: フォーカス中ホストの見出し（他ホストがある場合のみ）
// - OtherHostProjects: フォーカス外ホストごとのグループ（オンライン時はライブ一覧、
//   オフライン／未認証時は保存済みスナップショット）
// 呼び出し元: components/sidebar/WebShellSidebar.tsx。ホスト一覧と各ホストの capabilities は
// config/host-fanout.ts、保存済みホストは config/workspace-hosts.ts が提供する。

const GROUP_LABEL_CLASS =
  'flex w-full min-w-0 items-center gap-1.5 px-2 pb-1 pt-3 text-left text-[11px] font-medium text-muted-foreground';

// 【補足】現在フォーカス中の daemon のオリジン。baseUrl が空ならページ自身のオリジン。
// `new URL(x, base).origin` で相対 URL やパス付き URL もオリジン（スキーム+ホスト+ポート）に正規化する。
function useCurrentHostOrigin(): string {
  const workspace = useWorkspace();
  return new URL(
    workspace.baseUrl || window.location.origin,
    window.location.origin,
  ).origin;
}

/**
 * The canonical fan-out host set (saved hosts, remote connections, the way
 * back to the page origin when focused remote) minus the focused daemon.
 * `useFanoutOrigins` already adjusts for the focused host it knows via
 * DaemonTargetProvider; the filter/add here covers embedded shells that
 * render outside that provider, so the way-back group survives there too.
 *
 * 日本語
 * ファンアウト対象ホストの正規の集合（保存済みホスト、リモート接続、リモートにフォーカス中なら
 * ページのオリジンへ戻る手段）から、フォーカス中の daemon を除いたもの。`useFanoutOrigins` は
 * DaemonTargetProvider 経由で知っているフォーカス中ホストについて既に調整済みだが、ここでの
 * 除外・追加はそのプロバイダーの外で描画される埋め込みシェルにも対応するためで、そこでも
 * 「ローカルへ戻る」グループが残るようにする。
 */
function useOtherOrigins(origin: string): string[] {
  const origins = useFanoutOrigins();
  return useMemo(() => {
    const others = origins.filter((host) => host !== origin);
    const local = window.location.origin;
    if (origin !== local && !others.includes(local)) others.push(local);
    return others;
  }, [origins, origin]);
}

/**
 * Names the connected host above its live project list. Until another host is
 * saved there is nothing to tell apart, so the plain list stays unlabeled.
 *
 * 日本語
 * 接続中ホストの名前を、そのライブなプロジェクト一覧の上に表示する。別のホストが保存されるまでは
 * 区別する必要が無いので、通常の一覧はラベル無しのままにする。
 * 【補足】WorkspaceHostsEnabled コンテキストが false（ホスト機能無効）なら何も描画しない。
 */
export function WorkspaceHostHeading() {
  const enabled = useContext(WorkspaceHostsEnabled);
  return enabled ? <CurrentHostHeading /> : null;
}

function CurrentHostHeading() {
  const { t } = useI18n();
  const origin = useCurrentHostOrigin();
  const others = useOtherOrigins(origin);
  const availability = useDaemonAvailability();
  const statusLabel =
    availability === 'unavailable'
      ? t('workspaceHost.statusOffline')
      : availability === 'auth-required'
        ? t('workspaceHost.statusUnauthorized')
        : t('workspaceHost.focused');
  const statusHint =
    availability === 'unavailable'
      ? t('workspaceHost.offlineHint')
      : availability === 'auth-required'
        ? t('workspaceHost.unauthorizedHint')
        : t('workspaceHost.focusedHint');
  if (others.length === 0) return null;
  return (
    <div className={GROUP_LABEL_CLASS} title={origin}>
      <HostLabel origin={origin} />
      <span
        className={sectionStyles.badge}
        data-testid="host-focused-badge"
        title={statusHint}
      >
        {statusLabel}
      </span>
    </div>
  );
}

export type OpenHostSessionHandler = (
  origin: string,
  sessionId: string,
  workspaceCwd?: string,
) => void;

/**
 * Switch to a host (optionally preselecting a workspace): an in-app focus
 * change when the document's CSP already covers the origin, otherwise the
 * legacy full navigation that re-serves the shell widened for the host.
 *
 * 日本語
 * ホストへ切り替える（ワークスペースの事前選択も可）。ドキュメントの CSP（Content Security Policy）が
 * 既にそのオリジンを許可していればアプリ内でフォーカスを切り替え、そうでなければ旧来の
 * ページ全体の遷移で、そのホストを許可するよう広げた CSP 付きでシェルを配信し直してもらう。
 */
function useOpenHostedWorkspaceFlow(): (
  origin: string,
  workspaceId?: string,
) => void {
  const target = useDaemonTargetOptional();
  return (origin, workspaceId) => {
    if (target?.coversOrigin(origin)) {
      target.focusHost(workspaceId ? { origin, workspaceId } : { origin });
    } else {
      openHostedWorkspace(origin, workspaceId);
    }
  };
}

/**
 * Live projects on the other hosts, grouped by host among the focused one's
 * rank (#13727): when `rankOf` is provided, every group carries its own
 * flex order inside the sidebar's host container, so a focused switch keeps
 * all groups in place. Each group polls its own daemon; a host that drops
 * offline or rejects the saved credential keeps its last known projects
 * with a muted status hint.
 *
 * 日本語
 * 他ホスト上のライブなプロジェクトを、ホストごとにグループ化して表示する（フォーカス中ホストとの
 * 順位付けの中で、#13727）。`rankOf` が与えられると、各グループはサイドバーのホストコンテナ内で
 * 自分の flex の order を持つので、フォーカスを切り替えても全グループの位置が保たれる。
 * 各グループは自分の daemon をポーリングする。オフラインになった、または保存済み認証情報を
 * 拒否したホストは、最後に分かっていたプロジェクトを控えめなステータス表示付きで保持する。
 */
export function OtherHostProjects({
  onOpenHostSession,
  rankOf,
}: {
  onOpenHostSession?: OpenHostSessionHandler;
  rankOf?: (origin: string) => number;
}) {
  const enabled = useContext(WorkspaceHostsEnabled);
  return enabled ? (
    <OtherHosts onOpenHostSession={onOpenHostSession} rankOf={rankOf} />
  ) : null;
}

function OtherHosts({
  onOpenHostSession,
  rankOf,
}: {
  onOpenHostSession?: OpenHostSessionHandler;
  rankOf?: (origin: string) => number;
}) {
  const origin = useCurrentHostOrigin();
  const origins = useOtherOrigins(origin);
  const saved = useWorkspaceHosts();
  if (origins.length === 0) return null;
  return (
    <div
      data-testid="other-host-projects"
      style={rankOf ? { display: 'contents' } : undefined}
    >
      {origins.map((hostOrigin) => (
        <FanoutHostGroup
          key={hostOrigin}
          origin={hostOrigin}
          saved={
            saved.find((host) => host.origin === hostOrigin)?.workspaces ??
            NO_SAVED_WORKSPACES
          }
          onOpenHostSession={onOpenHostSession}
          order={rankOf?.(hostOrigin)}
        />
      ))}
    </div>
  );
}

const NO_SAVED_WORKSPACES: WorkspaceHost['workspaces'] = [];

function FanoutHostGroup({
  origin,
  saved,
  onOpenHostSession,
  order,
}: {
  origin: string;
  saved: WorkspaceHost['workspaces'];
  onOpenHostSession?: OpenHostSessionHandler;
  /** Flex paint order inside the ranked host list (#13727). （順位付けされたホスト一覧内での flex の描画順） */
  order?: number;
}) {
  const { t } = useI18n();
  const { workspaces, features, status, generation, refresh } =
    useHostCapabilities(origin);
  // The sidebar's preference is per host, so a group must read its own value
  // and only ask for question ordering when that host advertises it.
  // 日本語: サイドバーの並び順設定はホストごとなので、各グループは自分の値を読み、さらにそのホストが
  // 機能を公開しているときだけ「最後のユーザー質問順」の並びを要求する。
  const sortBy = features?.includes('session_last_user_prompt_sort')
    ? readSessionSort(origin)
    : undefined;
  const openHostWorkspace = useOpenHostedWorkspaceFlow();
  // Workspace removal runs over the host's own client: it is catalog
  // management with the user's own per-origin token, distinct from the
  // phase-1 read-only chat/terminal surface the fan-out rows stay under.
  // 日本語: ワークスペース削除はそのホスト自身のクライアントで実行する。これはユーザー自身の
  // オリジン別トークンによるカタログ管理であり、ファンアウト行が留まるフェーズ 1 の読み取り専用の
  // チャット／ターミナル操作とは別物である。
  const removal = useWorkspaceRemoval({
    removeWorkspace: (workspaceId, options) =>
      getHostClient(origin).workspaceById(workspaceId).remove(options),
    onRemoved: async () => {
      refresh();
    },
    onError: () => {},
    errorMessage: t('sidebar.removeWorkspaceError'),
  });
  // 【補足】ここでの kind === 'live' は daemon 所有の Live 会話ランタイム（音声会話用）を指し、
  // 一覧から除外する。変数名 liveWorkspaces の「live」は「ポーリングで得た現在の一覧」の意味で別物。
  const liveWorkspaces = useMemo(
    () => workspaces?.filter((workspace) => workspace.kind !== 'live'),
    [workspaces],
  );
  // A successful poll refreshes the saved catalog that doubles as the
  // offline snapshot; a failed poll leaves it untouched, so the last known
  // group survives an unreachable page-origin daemon.
  // 日本語: ポーリングに成功したら、オフライン時のスナップショットを兼ねる保存済みカタログを更新する。
  // 失敗したポーリングは手を付けないので、ページのオリジンの daemon に到達できなくても
  // 最後に分かっていたグループが残る。
  useEffect(() => {
    if (status === 'online' && liveWorkspaces) {
      rememberWorkspaceHost(origin, liveWorkspaces);
    }
  }, [origin, liveWorkspaces, status]);

  const offline = status === 'offline';
  const unauthorized = status === 'unauthorized';
  const live = !offline && !unauthorized;
  const statusHint = offline
    ? t('workspaceHost.statusOffline')
    : unauthorized
      ? t('workspaceHost.statusUnauthorized')
      : undefined;
  const statusDetail = offline
    ? t('workspaceHost.offlineHint')
    : unauthorized
      ? t('workspaceHost.unauthorizedHint')
      : undefined;
  const snapshotWorkspaces = liveWorkspaces ?? saved;

  return (
    <div style={order !== undefined ? { order } : undefined}>
      <button
        type="button"
        className={`${GROUP_LABEL_CLASS} hover:text-foreground`}
        title={statusDetail ?? t('workspaceHost.openHost', { host: origin })}
        onClick={() => openHostWorkspace(origin)}
      >
        <HostLabel origin={origin} />
        {statusHint && (
          <span
            className={sectionStyles.badge}
            data-testid="host-status"
            title={statusDetail}
          >
            {statusHint}
          </span>
        )}
      </button>
      {live && liveWorkspaces
        ? liveWorkspaces.map((workspace) => (
            <LiveHostWorkspace
              key={workspace.id}
              origin={origin}
              workspace={workspace}
              generation={generation}
              sortBy={sortBy}
              onOpenHostSession={onOpenHostSession}
              onRemoveWorkspace={removal.request}
            />
          ))
        : snapshotWorkspaces.map((workspace) => (
            <SnapshotHostWorkspaceRow
              key={workspace.id}
              origin={origin}
              workspace={workspace}
              disabled={unauthorized}
              disabledHint={statusDetail}
              onOpen={openHostWorkspace}
            />
          ))}
      <WorkspaceRemovalDialog
        removal={removal}
        currentSessionInCandidate={false}
      />
    </div>
  );
}

/**
 * One live workspace of a fan-out host. Sessions come from WorkspaceSection's
 * own catalog queries against the host's client; chat/terminal/name-trust
 * mutations are focused-host-only in this phase, while workspace removal is
 * offered on the row — it runs the daemon REST of that very host.
 *
 * 日本語
 * ファンアウト対象ホストのライブなワークスペース 1 件。セッションは WorkspaceSection 自身が
 * そのホストのクライアントに対して行うカタログ問い合わせから得る。このフェーズでは
 * チャット／ターミナル／名前変更・信頼の変更操作はフォーカス中ホストのみに限られるが、
 * ワークスペース削除は行に提示する（そのホスト自身の daemon REST を実行するため）。
 */
function LiveHostWorkspace({
  origin,
  workspace,
  generation,
  sortBy,
  onOpenHostSession,
  onRemoveWorkspace,
}: {
  origin: string;
  workspace: DaemonWorkspaceCapability;
  generation: number;
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  onOpenHostSession?: OpenHostSessionHandler;
  onRemoveWorkspace?: (workspace: DaemonWorkspaceCapability) => void;
}) {
  const { t } = useI18n();
  const openSession = (session: DaemonSessionSummary) => {
    if (onOpenHostSession) {
      onOpenHostSession(origin, session.sessionId, workspace.cwd);
    } else {
      // Without an in-app opener the legacy navigation still lands on the
      // right host and project.
      // 日本語: アプリ内で開く手段が無くても、旧来のページ遷移で正しいホストとプロジェクトに到達できる。
      openHostedWorkspace(origin, workspace.id);
    }
  };
  return (
    <WorkspaceSection
      workspace={workspace}
      remote={origin !== window.location.origin}
      client={getHostClient(origin)}
      reloadToken={generation}
      storageKey={`${origin}\0${workspace.id}`}
      untrustedLabel={t('sidebar.workspaceUntrusted')}
      readOnlyLabel={t('sidebar.workspaceReadOnly')}
      trustToOpenLabel={t('sidebar.workspaceTrustToOpen')}
      noSessionsLabel={t('sidebar.noSessions')}
      loadErrorLabel={t('sidebar.loadFailed')}
      untitledSessionLabel={t('sidebar.untitledSession')}
      sortBy={sortBy}
      organizationEnabled={false}
      channelGroupingEnabled={false}
      ungroupedLabel={t('sidebar.groupUngrouped')}
      showSessionDetails={false}
      headerActions={
        onRemoveWorkspace && workspace.removable
          ? () => (
              <WorkspaceMenu
                workspace={workspace}
                actions={{ remove: () => onRemoveWorkspace(workspace) }}
                triggerClassName={sectionStyles.workspaceHeaderAction}
              />
            )
          : undefined
      }
      renderSession={(session) => (
        <FanoutSessionRow
          key={session.sessionId}
          session={session}
          onOpen={() => openSession(session)}
        />
      )}
    />
  );
}

/**
 * The last known projects of a host whose live list is unavailable: still a
 * way over (offline), or inert until re-authenticated (unauthorized).
 *
 * 日本語
 * ライブ一覧が取得できないホストの、最後に分かっていたプロジェクト。オフラインならまだ
 * そちらへ移動する手段として機能し、未認証なら再認証されるまで操作不可にする。
 */
function SnapshotHostWorkspaceRow({
  origin,
  workspace,
  disabled,
  disabledHint,
  onOpen,
}: {
  origin: string;
  workspace: WorkspaceHost['workspaces'][number];
  disabled: boolean;
  disabledHint: string | undefined;
  onOpen: (origin: string, workspaceId?: string) => void;
}) {
  const Icon = origin === window.location.origin ? Folder : Server;
  return (
    <div className={sectionStyles.headerRow}>
      <button
        type="button"
        className={sectionStyles.header}
        disabled={disabled}
        title={disabledHint ?? `${origin} — ${workspace.cwd}`}
        onClick={() => onOpen(origin, workspace.id)}
      >
        <span className={sectionStyles.chevron}>
          <Icon
            className={sectionStyles.folderIcon}
            size={14}
            strokeWidth={1.4}
            aria-hidden="true"
          />
        </span>
        <span className={sectionStyles.headerContent}>
          <span className={sectionStyles.name}>
            {workspace.displayName ||
              workspace.cwd.split(/[\\/]/).filter(Boolean).pop() ||
              workspace.cwd}
          </span>
        </span>
      </button>
    </div>
  );
}

/**
 * A session of a fan-out host: opens through the sidebar's host-session
 * callback (which focuses the host in-app when covered) and carries no
 * mutation actions — those stay focused-host-only.
 *
 * 日本語
 * ファンアウト対象ホストのセッション 1 件。サイドバーのホストセッション用コールバック
 * （CSP で許可済みならアプリ内でそのホストにフォーカスする）で開き、変更系の操作は持たない
 * （それらはフォーカス中ホストのみ）。
 */
function FanoutSessionRow({
  session,
  onOpen,
}: {
  session: DaemonSessionSummary;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const displayName = session.displayName?.trim();
  const label = displayName || t('sidebar.untitledSession');
  // No visible id and no details tooltip on this row: two nameless sessions
  // must still be distinguishable by the one surface that can carry the id.
  // 日本語: この行には ID の表示も詳細ツールチップも無い。名前の無いセッションが 2 つあっても
  // 区別できるよう、ID を載せられる唯一の場所（title 属性）に ID の先頭 8 文字を入れる。
  const title = displayName
    ? label
    : `${label} · ${session.sessionId.slice(0, 8)}`;
  return (
    <div
      className={sidebarStyles.sessionRow}
      role="button"
      tabIndex={0}
      title={title}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen();
      }}
      onMouseEnter={(event) => measureSessionTitleScroll(event.currentTarget)}
    >
      {session.isPinned && (
        <PinIcon
          size={12}
          strokeWidth={2}
          className="shrink-0 text-primary"
          aria-hidden="true"
          data-testid="fanout-pinned-session"
        />
      )}
      <span className={sidebarStyles.sessionText} data-web-shell-session-title>
        <span className={sidebarStyles.sessionTextInner}>{label}</span>
      </span>
    </div>
  );
}
