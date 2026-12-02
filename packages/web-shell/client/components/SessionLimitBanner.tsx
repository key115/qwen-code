import { useI18n } from '../i18n';
import { Button } from './ui/button';

// 【補足】このファイルの役割: アクティブなセッション数がデーモンの上限に達したときに入力欄付近へ出すバナー。
// 「アイドル状態のセッションを解放するか、実行中の作業が終わるのを待てば続行できる」旨を表示し、
// 解放ボタン（onRelease）と閉じるボタン（onDismiss）を提供する。
// 呼び出し元: client/App.tsx（sessionLimitReached かつワークスペース文脈が有効なとき。
// onRelease で解放ダイアログを開き、onDismiss でフラグを下ろす）。
export function SessionLimitBanner({
  onRelease,
  onDismiss,
}: {
  onRelease: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();

  return (
    <div
      className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      role="alert"
      data-testid="session-limit-banner"
    >
      <p>{t('session.limit.reached')}</p>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onRelease}>
          {t('session.limit.release')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          aria-label={t('common.close')}
          title={t('common.close')}
        >
          ×
        </Button>
      </div>
    </div>
  );
}
