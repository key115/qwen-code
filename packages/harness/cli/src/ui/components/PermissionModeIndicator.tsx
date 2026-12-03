/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄の下のステータス行に「現在の権限モード（permission mode）」を表示する小さな部品。
// - 呼び出し元: components/StatusRow.tsx（uiState.showPermissionModeIndicator を渡す）。
// - 表示内容: モード名（色付き）＋「Shift+Tab で次のモードへ」のようなヒント
//   ＋ plan モード中なら「plan on」、目標（goal）機能が有効なら「goal on 3/20」などのバッジ。
// - 権限モードは「ツール実行前にユーザー確認をするか」を決める設定（default / acceptEdits / yolo / auto / dontAsk）。
import type React from 'react';
import { useContext, useEffect, useState } from 'react';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { Text } from 'ink';
import type { PermissionMode } from '@qwen-code/core';
import {
  permissionModeColor,
  WORK_STATE_COLORS,
  coreEvents,
  CoreEvent,
  GoalStatus,
  isUnlimitedGoalTurns,
  type TrustChangedPayload,
} from '@qwen-code/core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { resolveThemeColor, theme } from '../semantic-colors.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { Command } from '../key/keyBindings.js';
import {
  getLocalizedPermissionModeTitle,
  useI18nService,
} from '../i18n/index.js';

interface PermissionModeIndicatorProps {
  permissionMode: PermissionMode;
  allowPlanMode?: boolean;
}

/**
 * How often the goal badge re-reads the persisted goal to pick up out-of-band
 * changes (external cleanup, another process resuming this session).
 * coreEvents does not cross process boundaries, so this poll is the only
 * cross-process sync path.
 */
// 目標バッジが保存先を読み直す間隔。
// 外部での削除や、同じセッションを別プロセスが再開した場合は coreEvents がプロセス境界を越えないため、この定期確認で変更を取り込む。
const GOAL_BADGE_POLL_INTERVAL_MS = 3000;

export const PermissionModeIndicator: React.FC<
  PermissionModeIndicatorProps
> = ({ permissionMode }) => {
  const i18n = useI18nService();
  // Tolerant read (not `useConfig()`, which throws): this indicator also renders
  // in hosts that provide no Config, and every read below already defaults.
  // Config を渡さないホストでも表示するため、設定が見つからないと例外を投げる useConfig() は使わない。
  // 以下の各参照にはすでに既定値がある。
  const config = useContext(ConfigContext);
  const cycleHint = formatCommand(Command.CYCLE_PERMISSION_MODE);

  // 【補足】テーマ変更時に再描画させるためだけに呼ぶフック。戻り値は使わない。
  useThemeRevision();
  const color = permissionModeColor(permissionMode);
  const textColor = color.startsWith('#') ? color : resolveThemeColor(color);
  const textContent = getLocalizedPermissionModeTitle(permissionMode, i18n.get);

  // 【補足】targetMode は「ショートカットを押すと次に切り替わるモード」。ヒント文に表示するためだけに計算する。
  // yolo（確認なしで全実行）が設定で禁止されている場合は acceptEdits の次を auto に飛ばす。
  // 信頼されていないフォルダ（untrusted folder）では切り替えヒントの代わりにその旨を表示する。
  let subText = '';
  let targetMode: PermissionMode;
  const yoloDisabled = config?.isYoloModeDisabled() ?? false;
  // Cycle order: dontAsk → default → acceptEdits → yolo → auto → dontAsk
  // dontAsk、default、acceptEdits、yolo、auto の順に切り替え、最後は dontAsk に戻る。
  switch (permissionMode) {
    case 'dontAsk':
      targetMode = 'default';
      break;
    case 'default':
      targetMode = 'acceptEdits';
      break;
    case 'acceptEdits':
      targetMode = yoloDisabled ? 'auto' : 'yolo';
      break;
    case 'yolo':
      targetMode = 'auto';
      break;
    case 'auto':
      targetMode = 'dontAsk';
      break;
    default:
      targetMode = 'acceptEdits';
      break;
  }
  subText =
    config?.isTrustedFolder() === false
      ? i18n.get('status.permission.untrusted')
      : i18n.get('status.permission.cycle', {
          shortcut: cycleHint,
          mode: getLocalizedPermissionModeTitle(targetMode, i18n.get),
        });

  // Plan/goal state badges — shown AFTER the cycle hint, separated by |
  // 計画と目標の状態を示すバッジは、モード切り替えのヒントの後に縦線で区切って表示する。
  const isPlanActive = config?.isPlanMode() ?? false;
  // Badge is bound to the actual goal lifecycle: an owned goal stays visible
  // (active or paused) until the user clears it or the goal completes.
  // The badge value is read from the GoalManager at render time — the truth
  // source — so a missed event can never leave a stale badge; goal events
  // only trigger a re-render.
  // 所有する目標のバッジは、実行中でも一時停止中でも、ユーザーが解除するか目標が完了するまで表示する。
  // 描画時に状態の管理元である GoalManager から値を読む。
  // イベントは再描画を促すだけなので、取り逃がしたイベントの古い値に依存しない。
  // 【補足】`const [, setX]` は分割代入で 1 つ目（値）を捨てて setter だけ受け取る書き方。
  // 数値自体に意味はなく、増やすことで再描画を起こすための「バージョン番号」として使う。
  const [, setIndicatorVersion] = useState(0);

  // 【補足】useEffect の return で返す関数は後片付け（cleanup）。コンポーネント破棄時や config 変更時に
  // イベント購読を解除し、メモリリークや破棄後の setState を防ぐ。
  // TrustChanged は自セッションの ID と一致するときだけ再描画する。
  useEffect(() => {
    const bump = () => setIndicatorVersion((v) => v + 1);
    const onTrustChanged = ({ sessionId }: TrustChangedPayload) => {
      if (sessionId === config?.getSessionId()) bump();
    };

    coreEvents.on(CoreEvent.GoalUpdated, bump);
    coreEvents.on(CoreEvent.GoalCleared, bump);
    coreEvents.on(CoreEvent.TrustChanged, onTrustChanged);
    return () => {
      coreEvents.off(CoreEvent.GoalUpdated, bump);
      coreEvents.off(CoreEvent.GoalCleared, bump);
      coreEvents.off(CoreEvent.TrustChanged, onTrustChanged);
    };
  }, [config]);

  // coreEvents is process-local, so a goal changed by another process of the
  // SAME session (or removed by external cleanup) emits nothing here and would
  // leave a stale badge (the goal file is the source of truth). Poll it back
  // into sync.
  // coreEvents は同じプロセス内にしか届かない。
  // 同じセッションを別のプロセスから更新したり、外部から目標を削除したりした場合にも古いバッジが残らないよう、状態の保存元である目標ファイルを定期的に読み直す。
  useEffect(() => {
    const timer = setInterval(() => {
      const mgr = config?.getGoalManager();
      if (!mgr) return;
      const before = mgr.getBadgeStatus();
      mgr.refresh();
      if (mgr.getBadgeStatus() !== before) {
        setIndicatorVersion((v) => v + 1);
      }
    }, GOAL_BADGE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [config]);

  const goalManager = config?.getGoalManager();
  const goalBadge = goalManager?.getBadgeStatus();
  // Turn progress rendered next to the badge, e.g. "goal on 3/20". Read at
  // render time like the badge itself so it stays current as turns accrue.
  // 「goal on 3/20」のように、バッジの横にターンの進捗を表示する。
  // ターンが進むたびに最新値を表示できるよう、バッジと同じく描画時に読み取る。
  const badgeGoal = goalBadge ? goalManager?.getGoal() : null;
  // 【補足】例: turnsUsed=3, maxTurns=20 → " 3/20"、上限なし → " 3/unlimited"、maxTurns 未設定 → " 3"。
  const goalTurns = badgeGoal
    ? ` ${badgeGoal.turnsUsed}${badgeGoal.maxTurns ? `/${isUnlimitedGoalTurns(badgeGoal.maxTurns) ? 'unlimited' : badgeGoal.maxTurns}` : ''}`
    : '';

  return (
    <Text color={textColor}>
      {textContent ? textContent : null}
      {subText ? (
        <Text color={theme.text.secondary}>
          {textContent ? ' ' : ''}
          {subText}
        </Text>
      ) : null}
      {isPlanActive ? (
        <Text color={WORK_STATE_COLORS.plan}>
          {' | '}
          {i18n.get('status.permission.planOn')}
        </Text>
      ) : null}
      {goalBadge === GoalStatus.Active ? (
        <Text color={WORK_STATE_COLORS.goal}>
          {' | '}
          {i18n.get('status.permission.goalOn')}
          {goalTurns}
        </Text>
      ) : null}
      {goalBadge === GoalStatus.Paused ? (
        <Text color={WORK_STATE_COLORS.goal}>
          {' | '}
          {i18n.get('status.permission.goalPaused')}
          {goalTurns}
        </Text>
      ) : null}
    </Text>
  );
};
