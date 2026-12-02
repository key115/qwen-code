// 【補足】このファイルの役割: サイドバー/ナビゲーションに並ぶマネージドセッション 1 行の表示。
// - 呼び出し元: ManagedWorkspaceNavigation.tsx と ManagedSessionsPage.tsx。
// - ローカルセッション用サイドバー（../sidebar/WebShellSidebar.module.css）と同じスタイルと
//   ツールチップ（SessionDetailsTooltip）を流用し、見た目を揃えている。
// - 実行中（isManagedSessionRunning）なら状態ドットとローディング表示を出す。
// - actions（操作メニュー、通常は ManagedSessionActions）を右端に置ける。
import type { CSSProperties, ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { formatDateTime } from '../../utils/formatDateTime';
import { SessionDetailsTooltip } from '../sidebar/SessionDetailsTooltip';
import { measureSessionTitleScroll } from '../sidebar/sessionTitleScroll';
import styles from '../sidebar/WebShellSidebar.module.css';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import {
  isManagedSessionRunning,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';

export function ManagedSessionNavigationRow({
  session,
  active,
  workspaceLabel,
  onSelect,
  actions,
}: {
  session: ManagedAgentSessionSummary;
  active: boolean;
  workspaceLabel?: string;
  onSelect: () => void;
  actions?: ReactNode;
}) {
  const { t } = useI18n();
  const running = isManagedSessionRunning(session.phase);
  const label = session.title || session.sessionId;
  // 【補足】folder: ツールチップに出す「ワークスペース名 / 相対ディレクトリ」。cwdRelative が
  // '.'（ワークスペース直下）なら相対部分を省く。ワークスペース未割り当てなら代替文言。
  // ステータス表示は、ライフサイクルが active 以外（closed/archived 等）ならそれを優先し、
  // active ならフェーズ（実行段階）を表示する。
  const folder = session.workspace
    ? `${workspaceLabel || session.workspace.workspaceId}${session.workspace.cwdRelative === '.' ? '' : ` / ${session.workspace.cwdRelative}`}`
    : t('sidebar.noWorkspace');
  // 【補足】行全体は div に role="button" を付けたもので、Enter/Space キーでも選択できるようにしている
  // （アクセシビリティ対応）。マウスオーバー/フォーカス時に measureSessionTitleScroll で長いタイトルの
  // スクロールアニメーション距離を測り直す。actions 領域ではクリック/キー入力の伝播
  // （stopPropagation）を止め、メニュー操作で行の選択が発火しないようにしている。
  // CSS カスタムプロパティ '--session-actions-width' は CSSProperties 型に無いので as でキャストしている。
  return (
    <SessionDetailsTooltip
      session={{ sessionId: session.sessionId, workspaceCwd: folder }}
      label={label}
      time={formatDateTime(
        new Date(session.updatedAt || session.createdAt).toISOString(),
      )}
      completedUnread={false}
      statusLabel={t(
        session.lifecycleStatus && session.lifecycleStatus !== 'active'
          ? `managed.sessionState.${session.lifecycleStatus}`
          : `managed.phase.${session.phase}`,
      )}
      details={
        session.worktree && (
          <ManagedWorktreeStatus worktree={session.worktree} />
        )
      }
    >
      <div
        className={`${styles.sessionRow} ${active ? styles.currentSession : ''} ${running ? styles.runningSession : ''}`}
        data-managed-session-id={session.sessionId}
        role="button"
        tabIndex={0}
        aria-current={active ? 'page' : undefined}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect();
          }
        }}
        onMouseEnter={(event) => measureSessionTitleScroll(event.currentTarget)}
        onFocus={(event) => measureSessionTitleScroll(event.currentTarget)}
      >
        <span className={styles.sessionStatusSlot} aria-hidden="true">
          {running && (
            <span
              className={`${styles.sessionStatusDot} ${styles.sessionStatusDotRunning}`}
              data-web-shell-session-running
            />
          )}
        </span>
        <span className={styles.sessionText} data-web-shell-session-title>
          <span className={styles.sessionTextInner}>{label}</span>
        </span>
        <div
          className={styles.sessionMetaSlot}
          style={
            {
              '--session-actions-width': actions ? '26px' : '0px',
            } as CSSProperties
          }
        >
          {running && (
            <span
              className={styles.sessionLoading}
              role="status"
              aria-label={t('sidebar.running')}
            />
          )}
          {actions && (
            <div
              className={styles.sessionActions}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {actions}
            </div>
          )}
        </div>
      </div>
    </SessionDetailsTooltip>
  );
}
