// 【補足】このファイルの役割: セッションに設定された「Goal（目標）」の状態を 1 行で表示するストリップ。
// 状態（active/paused/...）、目的文、経過アクティブ時間、ターン数・トークン数の予算消費、
// および編集・一時停止・再開・クリアのボタンを表示する。ComposerStatusStack.tsx（入力欄の上）から使われ、
// 判定・整形用の関数 goalStatusTone() / hasVisibleGoal() などは dialogs/GoalsDialog.tsx、
// SessionGoalMarker.tsx、sidebar/WebShellSidebar.tsx でも共有される。
import { useEffect, useState } from 'react';
import type { GoalSnapshotV2, GoalStatus } from '@qwen-code/sdk/daemon';
import { Pause, Pencil, Play, Target, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { formatRuntime } from '../utils/formatRuntime';
import { formatContextTokens } from '../utils/formatTokenCount';
import { canResumeGoal } from '../utils/goalGate';
import styles from './GoalStatusStrip.module.css';

// 【補足】active 状態の間、経過時間表示を 1 秒ごとに更新する間隔。
const TICK_INTERVAL_MS = 1000;

/**
 * Lifecycle tone shared by the strip's status text and the Goals page's
 * status pill / budget fills. Maps onto the shared execution-status palette
 * (App.module.css) the cockpit and workflow inspector already use, so a
 * goal's state reads the same colour everywhere: active = in flight,
 * paused/blocked/usage_limited = needs attention, complete = done. Matches
 * GoalStatusMessage's warning/success language.
 *
 * 日本語
 * ストリップの状態テキストと、Goals ページの状態ピル・予算バーの塗りで共有するライフサイクルの色調。
 * コックピットやワークフローインスペクターが既に使っている共通の実行状態パレット（App.module.css）に
 * 対応付けることで、Goal の状態がどこでも同じ色で読めるようにする: active = 進行中、
 * paused/blocked/usage_limited = 要注意、complete = 完了。GoalStatusMessage の warning/success の
 * 表現とも一致させている。
 */
export function goalStatusTone(
  status: GoalStatus,
): 'running' | 'attention' | 'done' {
  if (status === 'active') return 'running';
  if (status === 'complete') return 'done';
  return 'attention';
}

/**
 * Whether a Goal is still a navigation aid: an absent or completed goal is
 * hidden, matching the Goals listings' `complete` filter. The strip, the
 * sidebar's reservation/marker decision and the marker's own guard all read
 * this one predicate so the three surfaces cannot drift apart.
 *
 * 日本語
 * Goal がまだナビゲーションの手がかりとして意味を持つかどうか。存在しない Goal と完了した Goal は
 * 非表示にし、Goals 一覧の `complete` フィルタと一致させる。ストリップ、サイドバーの領域確保/マーカー判定、
 * マーカー自身のガードがすべてこの 1 つの判定を読むので、3 つの画面の挙動がずれない。
 * 【補足】戻り値型 `goal is T` は型ガード（type guard）。true が返った分岐では TypeScript が goal を
 * null/undefined ではない T 型として扱う（Java の instanceof パターンマッチに近い）。
 */
export function hasVisibleGoal<T extends { status: GoalStatus }>(
  goal: T | null | undefined,
): goal is T {
  return goal != null && goal.status !== 'complete';
}

export interface GoalStatusStripProps {
  snapshot: GoalSnapshotV2;
  busy?: boolean;
  onEdit: () => void;
  onPause: () => void;
  onResume: () => void;
  onClear: () => void;
  /** Open the Goals page listing every goal. Absent on surfaces where that
   * page is unavailable — the affordance then does not render.
   * （すべての Goal を一覧する Goals ページを開く。そのページを使えない画面では渡されず、
   * その場合はボタン自体を描画しない） */
  onOpenGoals?: () => void;
}

// 【補足】Goal の累積アクティブ時間（ミリ秒）。サーバーが記録した activeTimeMs に、active 状態なら
// 最終更新時刻（updatedAt）から現在時刻までの差分を加えて、リアルタイムに増えていくように見せる。
export function getGoalActiveTimeMs(
  snapshot: GoalSnapshotV2,
  now: number,
): number {
  const goal = snapshot.goal;
  if (!goal) return 0;
  return (
    goal.activeTimeMs +
    (goal.status === 'active' ? Math.max(0, now - goal.updatedAt) : 0)
  );
}

// 【補足】トークン使用量のラベル（例: "12k tokens" / "12k / 100k tokens"）。未使用（0 以下）なら undefined で非表示。
// `NonNullable<GoalSnapshotV2['goal']>` は goal プロパティの型から null/undefined を除いた型。
export function getGoalTokenLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (goal.tokensUsed === undefined || goal.tokensUsed <= 0) return undefined;
  const used = formatContextTokens(goal.tokensUsed);
  return goal.tokenBudget === undefined
    ? t('goal.tokens', { used })
    : t('goal.tokensOfBudget', {
        used,
        budget: formatContextTokens(goal.tokenBudget),
      });
}

/**
 * Active time, against its ceiling when `model.goalMaxActiveMinutes` armed
 * one for this Goal.
 *
 * 日本語
 * アクティブ時間。設定 `model.goalMaxActiveMinutes` によりこの Goal に上限が設定されていれば、
 * その上限と並べて表示する。
 */
export function getGoalActiveTimeLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  activeTimeMs: number,
  t: ReturnType<typeof useI18n>['t'],
): string {
  return goal.activeTimeBudgetMs === undefined
    ? formatRuntime(activeTimeMs)
    : t('goal.activeOfBudget', {
        used: formatRuntime(activeTimeMs),
        budget: formatRuntime(goal.activeTimeBudgetMs),
      });
}

/**
 * Finished turns against the ceiling `model.goalMaxTurns` armed. A Goal with
 * no turn ceiling shows no turn figure here: the strip is one line, and the
 * count alone says nothing about how much room is left. Zero stays hidden,
 * as it does for tokens.
 *
 * 日本語
 * 完了したターン数を、設定 `model.goalMaxTurns` で設定された上限と並べて表示する。ターン上限の無い
 * Goal ではここにターン数を出さない: ストリップは 1 行しかなく、回数だけでは残りの余裕が何も分からないため。
 * トークンと同様、0 の場合も非表示にする。
 */
export function getGoalTurnBudgetLabel(
  goal: NonNullable<GoalSnapshotV2['goal']>,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (goal.turnBudget === undefined || goal.turnCount <= 0) return undefined;
  return t('goal.turnsOfBudget', {
    count: goal.turnCount,
    budget: goal.turnBudget,
  });
}

export function GoalStatusStrip({
  snapshot,
  busy = false,
  onEdit,
  onPause,
  onResume,
  onClear,
  onOpenGoals,
}: GoalStatusStripProps) {
  const { t } = useI18n();
  const goal = snapshot.goal;
  const [now, setNow] = useState(() => Date.now());

  // 【補足】active の間だけ 1 秒ごとに now を更新して経過時間表示を再描画する。状態が変われば
  // クリーンアップでタイマーを止める。
  useEffect(() => {
    if (goal?.status !== 'active') return;
    const id = window.setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [goal?.status]);

  if (!hasVisibleGoal(goal)) return null;

  // 【補足】ここに来た時点で hasVisibleGoal の型ガードにより goal は非 null と確定している。
  // 一時停止は active のときだけ、再開可否は utils/goalGate.ts の canResumeGoal() で判定する。
  const canPause = goal.status === 'active';
  const canResume = canResumeGoal(goal);
  const tokenLabel = getGoalTokenLabel(goal, t);
  const turnLabel = getGoalTurnBudgetLabel(goal, t);

  return (
    <div
      className={styles.root}
      data-testid="goal-status-strip"
      data-web-shell-goal-status=""
    >
      <Target className={styles.target} size={17} aria-hidden="true" />
      <div className={styles.summary}>
        <span
          className={styles.status}
          data-status={goalStatusTone(goal.status)}
        >
          {t(`goal.status.${goal.status}`)}
        </span>
        <span className={styles.activity}>
          {t(`goal.activity.${snapshot.activity}`)}
        </span>
        <span className={styles.objective} title={goal.objective}>
          {goal.objective}
        </span>
        <span className={styles.separator} aria-hidden="true">
          ·
        </span>
        <span className={styles.elapsed} data-testid="goal-active-elapsed">
          {getGoalActiveTimeLabel(goal, getGoalActiveTimeMs(snapshot, now), t)}
        </span>
        {turnLabel ? (
          <>
            <span className={styles.separator} aria-hidden="true">
              ·
            </span>
            <span className={styles.elapsed} data-testid="goal-active-turns">
              {turnLabel}
            </span>
          </>
        ) : null}
        {tokenLabel ? (
          <>
            <span className={styles.separator} aria-hidden="true">
              ·
            </span>
            <span className={styles.elapsed} data-testid="goal-active-tokens">
              {tokenLabel}
            </span>
          </>
        ) : null}
      </div>
      <div className={styles.actions}>
        {onOpenGoals && (
          <button
            type="button"
            className={`${styles.action} ${styles.goalsAction}`}
            onClick={onOpenGoals}
            title={t('goals.viewAll')}
            aria-label={t('goals.viewAll')}
            data-testid="goal-open-goals"
          >
            <Target size={16} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={styles.action}
          onClick={onEdit}
          disabled={busy}
          title={t('goal.edit')}
          aria-label={t('goal.edit')}
        >
          <Pencil size={16} aria-hidden="true" />
        </button>
        {canPause && (
          <button
            type="button"
            className={styles.action}
            onClick={onPause}
            disabled={busy}
            title={t('goal.pause')}
            aria-label={t('goal.pause')}
          >
            <Pause size={16} aria-hidden="true" />
          </button>
        )}
        {canResume && (
          <button
            type="button"
            className={styles.action}
            onClick={onResume}
            disabled={busy}
            title={t('goal.resume')}
            aria-label={t('goal.resume')}
          >
            <Play size={16} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={styles.action}
          onClick={onClear}
          disabled={busy}
          title={t('goals.clear')}
          aria-label={t('goals.clear')}
        >
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
