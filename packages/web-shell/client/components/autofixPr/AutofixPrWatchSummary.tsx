/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 件の PR 自動修正ウォッチ（`/autofix-pr` の監視）の状態サマリー表示コンポーネント。
// - フェーズ（監視中/修正中/idle 等）、push 回数、最終チェック時刻、人の対応が必要な項目、操作ボタンを描画する。
// - 利用元: components/dialogs/ScheduledTasksDialog.tsx（スケジュールタスクのカード）と
//   components/dialogs/AutofixPrWatchesDialog.tsx（PR ウォッチ一覧ページ）。
// - フェーズ判定は utils/autofixPrWatches.ts の watchPhase() に委譲。表示専用でデーモン通信は行わない
//   （ボタン押下時の処理は props のコールバックとして呼び出し元が渡す）。
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import { watchPhase } from '../../utils/autofixPrWatches';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import styles from './AutofixPrWatchSummary.module.css';

// 【補足】主操作ボタン（Resume / Restart など）の表示内容とハンドラ。busy は実行中で無効化するためのフラグ。
export interface AutofixPrWatchAction {
  label: string;
  hint?: string;
  busy?: boolean;
  onClick: () => void;
}

interface AutofixPrWatchSummaryProps {
  watch: DaemonAutofixPrWatch;
  /** The scheduled task showing it no longer drives the watch. （表示元のスケジュールタスクが、もはやこのウォッチを駆動していない） */
  stale?: boolean;
  /** Show the PR as a link heading (the PR watches page); a scheduled-task
   * card names it in its own title.
   *
   * 日本語
   * PR を見出しリンクとして表示する（PR ウォッチ一覧ページ用）。スケジュールタスクのカードは
   * 自身のタイトルで PR を示すので不要。 */
  showPr?: boolean;
  /** Open the session that owns the watch; absent when it is no session of
   * this Web Shell.
   *
   * 日本語
   * ウォッチを所有するセッションを開く。そのセッションがこの Web Shell のものでなければ未指定。 */
  onOpenSession?: () => void;
  /** Optional primary recovery action (e.g. Resume or Restart watch). （任意の主たる復旧操作（例: ウォッチの Resume や Restart）） */
  primaryAction?: AutofixPrWatchAction;
  /** Run `/autofix-pr stop <n>` (in the owning session or a new session). （`/autofix-pr stop <n>` を実行する（所有セッション内、または新規セッションで）） */
  onStop?: () => void;
  stopLabel?: string;
  stopHint?: string;
  stopping?: boolean;
  /** Disable primary and stop actions while another watch action is in flight. （別のウォッチ操作の実行中は主操作と停止操作を無効化する） */
  actionsDisabled?: boolean;
  /** Its session is no session of this Web Shell: say where to stop it. （所有セッションがこの Web Shell のものではない: どこで停止すべきかを案内する） */
  outsideDaemon?: boolean;
}

// 【補足】1 分のミリ秒数（`60_000` の `_` は数値の桁区切りで、Java と同様の表記）。修正経過分数の計算に使う。
const MINUTE_MS = 60_000;

/**
 * One watch's state, as `qwen autofix-pr status` reports it: where the watch
 * is, its pushes and last check, and the items left for a person. Shared by
 * the scheduled-task card of a watch and the PR watches page.
 *
 * 日本語
 * `qwen autofix-pr status` が報告するのと同じ、1 件のウォッチの状態: ウォッチがどの段階にあるか、
 * push 回数と最終チェック、そして人が対応すべき残項目。ウォッチのスケジュールタスクカードと
 * PR ウォッチ一覧ページで共有される。
 */
export function AutofixPrWatchSummary({
  watch,
  stale = false,
  showPr = false,
  onOpenSession,
  primaryAction,
  onStop,
  stopLabel,
  stopHint,
  stopping = false,
  actionsDisabled = false,
  outsideDaemon = false,
}: AutofixPrWatchSummaryProps) {
  const { t } = useI18n();
  const phase = watchPhase(watch);
  // 【補足】即時実行関数（IIFE）でフェーズごとの表示文言を求める。switch は AutofixPrWatchPhase の全ケースを
  // 網羅しているため、TypeScript の網羅性チェックにより戻り値は string に確定する。
  // fixing では修正開始時刻（fix.startedAt）からの経過分数を表示し、時刻が無い/不正なら「開始中」とする。
  const phaseText = (() => {
    switch (phase) {
      case 'merged':
        return t('autofixPrWatches.phase.merged');
      case 'closed':
        return t('autofixPrWatches.phase.closed');
      case 'ended':
        return t('autofixPrWatches.phase.ended', {
          reason: watch.ended?.reason ?? '',
        });
      case 'unscheduled':
        return t('autofixPrWatches.phase.unscheduled');
      case 'fixing': {
        const started = watch.fix?.startedAt
          ? Date.parse(watch.fix.startedAt)
          : NaN;
        return Number.isNaN(started)
          ? t('autofixPrWatches.phase.fixingStarting')
          : t('autofixPrWatches.phase.fixing', {
              minutes: Math.max(
                0,
                Math.floor((Date.now() - started) / MINUTE_MS),
              ),
            });
      }
      case 'abandonedFix':
        return t('autofixPrWatches.phase.abandonedFix');
      case 'watching':
        return t('autofixPrWatches.phase.watching');
      case 'idle':
        return t('autofixPrWatches.phase.idle');
    }
  })();
  // 【補足】見出し横に「·」区切りで並べる事実一覧。lastRound（最後の修正ラウンド）は存在する場合のみ
  // スプレッド構文 `...[]` で条件付きに追加する。
  const facts = [
    t('autofixPrWatches.pushes', {
      count: watch.pushes,
      max: watch.maxPushes,
    }),
    watch.lastCheck
      ? t('autofixPrWatches.lastCheck', {
          when: formatRelativeTime(watch.lastCheck, t),
        })
      : t('autofixPrWatches.neverChecked'),
    ...(watch.lastRound
      ? [
          t('autofixPrWatches.lastRound', {
            when: formatRelativeTime(watch.lastRound, t),
          }),
        ]
      : []),
  ];

  // 【補足】描画内容: 見出し（PR リンク・フェーズ・事実）、stale 警告、needsHuman（人の対応待ち項目）の
  // 折りたたみリスト、操作ボタン群、外部セッション案内。styles[`phase_${phase}`] でフェーズ別の色を当てる。
  // 停止中（stopping）や主操作実行中（busy）は、競合を避けるため相互のボタンを無効化する。
  return (
    <div className={styles.summary} data-testid="autofix-pr-watch">
      <div className={styles.headline}>
        {showPr && (
          <a
            className={styles.prLink}
            href={watch.url}
            target="_blank"
            rel="noreferrer noopener"
            title={watch.url}
          >
            {watch.repo}#{watch.pr}
          </a>
        )}
        <span
          className={`${styles.phase} ${styles[`phase_${phase}`] ?? ''}`}
          data-phase={phase}
        >
          {phaseText}
        </span>
        <span className={styles.facts}>{facts.join(' · ')}</span>
      </div>
      {stale && (
        <div className={styles.stale}>{t('autofixPrWatches.staleTask')}</div>
      )}
      {watch.needsHuman.length > 0 && (
        <details className={styles.needsHuman}>
          <summary>
            {t('autofixPrWatches.needsHuman', {
              count: watch.needsHuman.length,
            })}
          </summary>
          <ul>
            {watch.needsHuman.map((item, index) => (
              <li key={`${item.at}:${index}`} title={item.at}>
                {item.text}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(onOpenSession || primaryAction || onStop) && (
        <div className={styles.actions}>
          {onOpenSession && (
            <button
              type="button"
              className={styles.action}
              onClick={onOpenSession}
            >
              {t('autofixPrWatches.openSession')}
            </button>
          )}
          {primaryAction && (
            <button
              type="button"
              className={styles.action}
              onClick={primaryAction.onClick}
              disabled={actionsDisabled || primaryAction.busy || stopping}
              title={primaryAction.hint}
            >
              {primaryAction.label}
            </button>
          )}
          {onStop && (
            <button
              type="button"
              className={styles.action}
              onClick={onStop}
              disabled={actionsDisabled || stopping || primaryAction?.busy}
              title={
                stopHint ?? t('autofixPrWatches.stopHint', { pr: watch.pr })
              }
            >
              {stopLabel ?? t('autofixPrWatches.stop')}
            </button>
          )}
        </div>
      )}
      {outsideDaemon && (
        <div className={styles.hint}>{t('autofixPrWatches.outsideDaemon')}</div>
      )}
    </div>
  );
}
