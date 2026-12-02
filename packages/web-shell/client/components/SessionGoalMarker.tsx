/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionGoalInfo } from '@qwen-code/sdk/daemon';
import { Target } from 'lucide-react';
import { useI18n } from '../i18n';
import { goalStatusTone, hasVisibleGoal } from './GoalStatusStrip';
import styles from './SessionGoalMarker.module.css';

// 【補足】このファイルの役割: サイドバーのセッション一覧で、ゴール（Goal: セッションに設定された
// 長期目標）を持つセッションの行に表示する小さなアイコン（マーカー）。ゴールの状態に応じて色調
// （running / attention / done）を data-status 属性で切り替える。
// 主な呼び出し元: components/sidebar/WebShellSidebar.tsx（通常一覧では onOpen 付き、アーカイブ一覧では無し）。
// 状態判定の補助関数 goalStatusTone() / hasVisibleGoal() は components/GoalStatusStrip.tsx で定義。

interface SessionGoalMarkerProps {
  /** The session's goal projection from the catalog (disk sidecar). （カタログ（ディスク上のサイドカーファイル）から得たセッションのゴール情報） */
  goal: DaemonSessionGoalInfo;
  /**
   * Opens the session — the same action as the row. Absent on surfaces
   * whose rows do not open (archived list), where the marker is a pure
   * indicator.
   *
   * 日本語
   * セッションを開く（行をクリックしたときと同じ動作）。行を開けない画面（アーカイブ一覧）では
   * 指定されず、その場合マーカーは純粋な表示専用のインジケーターになる。
   */
  onOpen?: () => void;
}

/**
 * The sidebar's goal marker: the app-wide Goals glyph tinted with the same
 * lifecycle tone as the Goals page, so a session carrying a Goal reads at a
 * glance. Completed goals render nothing — both Goals listings filter
 * `complete`, and the sidebar follows the same policy.
 *
 * 日本語
 * サイドバーのゴールマーカー。アプリ共通の Goals アイコンを、Goals ページと同じライフサイクルの
 * 色調で着色したもので、ゴールを持つセッションが一目で分かるようにする。完了したゴールは何も描画しない。
 * Goals の一覧はどちらも `complete` を除外しており、サイドバーも同じ方針に従う。
 */
export function SessionGoalMarker({ goal, onOpen }: SessionGoalMarkerProps) {
  const { t } = useI18n();
  // 【補足】hasVisibleGoal は「goal が存在し complete でない」ことを判定する型ガード関数。
  if (!hasVisibleGoal(goal)) return null;
  const label = t('sidebar.sessionGoal', {
    status: t(`goal.status.${goal.status}`),
    objective: goal.objective,
  });
  const icon = (
    <Target
      size={14}
      strokeWidth={1.5}
      className={styles.goalMarkerIcon}
      data-status={goalStatusTone(goal.status)}
      aria-hidden="true"
    />
  );
  // 【補足】onOpen が無ければ表示専用の <span role="img">、あれば <button> として描画する。
  // ボタンのクリック・ダブルクリック・Enter キーは stopPropagation() で親の行要素へ伝播させない
  // （行自身のクリック/ダブルクリック（名前変更等）のハンドラが二重に動かないようにするため）。
  if (!onOpen) {
    return (
      <span
        className={styles.goalMarker}
        data-testid="session-goal-marker"
        data-status={goalStatusTone(goal.status)}
        role="img"
        aria-label={label}
        title={label}
      >
        {icon}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={styles.goalMarker}
      data-testid="session-goal-marker"
      data-status={goalStatusTone(goal.status)}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.stopPropagation();
      }}
    >
      {icon}
    </button>
  );
}
