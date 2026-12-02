// 【補足】このファイルの役割: マネージドセッションのチャット入力付近に出す進行状況表示
// （送信中 / 読み込み中 / 実行フェーズと経過秒数）。
// - 呼び出し元: ManagedSessionsPage.tsx。
// - ローカルセッションのストリーミング状態表示（../StreamingStatus.module.css）とスタイルを共有する。
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { isManagedSessionRunning } from './managed-agent-provider';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useI18n } from '../../i18n';
import { Spinner } from '../ui/spinner';
import styles from '../StreamingStatus.module.css';

export function ManagedSessionProgress({
  summary,
  submitting,
  loading,
}: {
  summary?: ManagedAgentSessionSummary;
  submitting: boolean;
  loading: boolean;
}) {
  const { t } = useI18n();
  const active = summary && isManagedSessionRunning(summary.phase);
  // 【補足】useSharedNow は有効な間だけ定期的に現在時刻を更新する共有タイマーフック
  // （hooks/useSharedNow.ts）。経過時間 = now - admittedAt（サーバーが受け付けた時刻）を秒で表示する。
  // 表示の優先順位は 送信中 > 読み込み中 > 実行フェーズ。いずれでもなければ何も描画しない。
  // summary! は非 null アサーション（TypeScript に「ここでは undefined でない」と伝える記法）。
  const now = useSharedNow(Boolean(active));
  if (!submitting && !loading && !active) return null;

  return (
    <div className={styles.status} data-managed-progress>
      <Spinner className={styles.spinner} aria-hidden="true" />
      <span className={styles.label} role="status">
        {submitting
          ? t('managed.sending')
          : loading
            ? t('managed.loading')
            : t(`managed.phase.${summary!.phase}`)}
      </span>
      {active && !submitting && !loading && (
        <span className={styles.meta}>
          {t('managed.elapsed', {
            seconds: Math.max(0, Math.floor((now - summary.admittedAt) / 1000)),
          })}
        </span>
      )}
      {active && !submitting && !loading && (
        <span className="sr-only">{t('managed.runningHint')}</span>
      )}
    </div>
  );
}
