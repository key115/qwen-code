/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import type { WorkspaceRemovalController } from './useWorkspaceRemoval';
import styles from './WorkspaceRemovalDialog.module.css';

// 【補足】このファイルの役割: ワークスペース削除の確認ダイアログ（表示のみ）。削除の状態遷移と
// daemon 呼び出しは ./useWorkspaceRemoval.ts のコントローラーが担い、本コンポーネントは
// その状態（candidate / activity / submitting / remoteInProgress）を描画してボタン操作を返すだけ。
// 呼び出し元: components/sidebar/WebShellSidebar.tsx、./WorkspacesOverviewPanel.tsx、
// ./WorkspaceHostProjects.tsx。

export interface WorkspaceRemovalDialogProps {
  removal: WorkspaceRemovalController;
  /**
   * The forced retry targets the workspace the active session lives in; the
   * dialog explains and disables it. Mirrored by the hook's `blockForce`.
   *
   * 日本語
   * 強制再試行（forced retry）がアクティブなセッションが属するワークスペースを対象とする場合、
   * ダイアログはその旨を説明してボタンを無効化する。フック側の `blockForce` と対になる。
   */
  currentSessionInCandidate: boolean;
}

/**
 * Confirm dialog for removing a workspace, shared by the sidebar rows and
 * the Workspaces panel. Renders nothing until the controller holds a
 * candidate.
 *
 * 日本語
 * ワークスペース削除の確認ダイアログ。サイドバーの行とワークスペースパネルで共有する。
 * コントローラーが削除候補（candidate）を持つまで何も描画しない。
 */
export function WorkspaceRemovalDialog({
  removal,
  currentSessionInCandidate,
}: WorkspaceRemovalDialogProps) {
  const { t } = useI18n();
  const { candidate, activity, submitting, remoteInProgress } = removal;
  if (!candidate) return null;
  // 【補足】表示の切り替え:
  // - activity が null: 通常の確認文と「削除」ボタン
  // - activity あり: daemon が 409 workspace_busy で返した稼働状況（セッション数、実行中プロンプト、
  //   接続数など）を列挙し、ボタンは「強制削除」になる
  // - remoteInProgress: 別の書き込み処理が進行中で、フックが自動再試行している最中
  // 送信中はダイアログを閉じられない（ただし再試行待ち中は閉じて中断できる）。
  return (
    <DialogShell
      title={t('sidebar.removeWorkspaceTitle')}
      size="sm"
      onClose={() => {
        if (!submitting || remoteInProgress) {
          removal.dismiss();
        }
      }}
    >
      <div className={styles.confirmContent}>
        <p className={styles.confirmDescription}>
          {activity
            ? t('sidebar.removeWorkspaceBusy', { name: candidate.cwd })
            : t('sidebar.removeWorkspaceConfirm', { name: candidate.cwd })}
        </p>
        {activity && (
          <ul className={styles.activityList}>
            <li>
              {t('sidebar.removeWorkspaceSessions', {
                count: activity.sessions,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspacePrompts', {
                count: activity.activePrompts,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspaceStarts', {
                count: activity.pendingSessionStarts,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspaceConnections', {
                count: activity.acpConnections,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspaceMemoryTasks', {
                count: activity.memoryTasks,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspaceWorkers', {
                count: activity.channelWorkers,
              })}
            </li>
            <li>
              {t('sidebar.removeWorkspaceVoiceSessions', {
                count: activity.voiceSessions ?? 0,
              })}
            </li>
          </ul>
        )}
        {activity && currentSessionInCandidate && (
          <p className={styles.confirmDescription}>
            {t('sidebar.removeWorkspaceCurrentSession')}
          </p>
        )}
        {remoteInProgress && (
          <p className={styles.confirmDescription}>
            {t('sidebar.removeWorkspaceInProgress')}
          </p>
        )}
        <div className={styles.confirmActions}>
          <button
            className={styles.secondaryButton}
            type="button"
            disabled={submitting && !remoteInProgress}
            onClick={removal.dismiss}
          >
            {t('common.cancel')}
          </button>
          <button
            className={styles.dangerButton}
            type="button"
            disabled={
              submitting ||
              remoteInProgress ||
              (activity !== null && currentSessionInCandidate)
            }
            onClick={() => void removal.confirm()}
          >
            {activity
              ? t('sidebar.forceRemoveWorkspace')
              : t('sidebar.removeWorkspace')}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}
