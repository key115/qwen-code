import { getTranslator, useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  QwenSubscriptionStatus,
  type QwenSubscriptionStatusProps,
} from './QwenSubscriptionStatus';
import styles from './QwenSubscriptionSidebarStatus.module.css';

// 【補足】このファイルの役割: Qwen サブスクリプションの状態表示の「サイドバー（コンパクト）版」。
// - ダイアログ版の ./QwenSubscriptionStatus.tsx と同じ props（QwenSubscriptionStatusProps）を受け取り、
//   幅の狭い領域（VS Code 拡張のサイドバー等）向けに説明文を省いたボタン中心のレイアウトで描画する。
// - 呼び出し元: ./QwenSubscriptionPanel.tsx の QwenSubscriptionView が dialog=false のときに使う。
// - 状態ごとの分岐:
//   - ready: ダイアログ版をそのまま再利用する。
//   - purchase-required（契約が必要）: サインイン済み表示・購入待ちメッセージ・操作ボタンを表示。
//   - それ以外（waiting / query-error / error）: 状態メッセージ、認可リンク、再試行/キャンセルボタン。
// - テスト: QwenSubscriptionSidebarStatus.dom.test.tsx

// 【補足】ホストの表示言語に関係なく常に英語で訳す翻訳関数。purchase-required の表示だけはこれを使い、
// lang="en" を付けて英語で表示する（テスト「shows only purchase action buttons in a Chinese host」で、
// zh-CN のホストでも英語のボタン名になることを確認している）。
// 【推測】購入ページやプラン名が英語のみのため、表記を揃える意図と思われる。
const english = getTranslator('en');

export function QwenSubscriptionSidebarStatus(
  props: QwenSubscriptionStatusProps,
) {
  const {
    state,
    onOpenAuthorization,
    onOpenPurchase,
    onRetry,
    onSwitchProvider,
    onUseAnotherAccount,
    onCancel,
  } = props;
  const { t } = useI18n();
  if (state.status === 'ready') {
    return <QwenSubscriptionStatus {...props} />;
  }
  // 【補足】操作ボタンの組み立て: canCheckAgain（購入後の再確認が可能）なら「再確認」のみ、
  // そうでなければ「プランを見る」「プロバイダーを切り替える」。どちらの場合も最後に「別のアカウントを使う」を足す。
  // ボタンの見た目は plans=主ボタン、account=リンク風、その他=枠線ボタン。
  // 【補足】state.status での if 分岐により、TypeScript はユニオン型 QwenSubscriptionState を
  // 該当する型に絞り込む（型の絞り込み / narrowing）。そのため state.plan などに安全にアクセスできる。
  if (state.status === 'purchase-required') {
    const actions = state.canCheckAgain
      ? [
          {
            key: 'check',
            label: english('subscription.checkAgain'),
            onClick: onRetry,
            disabled: state.checking,
          },
        ]
      : [
          {
            key: 'plans',
            label: english('subscription.openPlans'),
            onClick: onOpenPurchase,
            disabled: false,
          },
          {
            key: 'provider',
            label: english('subscription.switchProvider'),
            onClick: onSwitchProvider,
            disabled: false,
          },
        ];
    actions.push({
      key: 'account',
      label: english('subscription.useAnotherAccount'),
      onClick: onUseAnotherAccount,
      disabled: false,
    });
    return (
      <section
        aria-label={english('subscription.title')}
        lang="en"
        className={styles.content}
      >
        <p className={styles.success}>
          ✓{' '}
          {english('subscription.signedInWithPlan', {
            email: state.email,
            plan: state.plan,
          })}
        </p>
        <div role="status" className={styles.message}>
          <p className={styles.title}>{english('subscription.included')}</p>
          <p>
            {english('subscription.purchase-required', { plan: state.plan })}
          </p>
          <p
            role={state.message && !state.checking ? 'alert' : undefined}
            className={state.message && !state.checking ? styles.error : ''}
          >
            {state.checking
              ? english('subscription.checking')
              : (state.message ?? english('subscription.waitingForPurchase'))}
          </p>
        </div>
        <div className={styles.actions}>
          {actions.map((action) => (
            <Button
              key={action.key}
              type="button"
              variant={
                action.key === 'account'
                  ? 'link'
                  : action.key === 'plans'
                    ? 'default'
                    : 'outline'
              }
              aria-label={action.label}
              className={
                action.key === 'account' ? styles.accountAction : styles.action
              }
              onClick={action.onClick}
              disabled={action.disabled}
            >
              {action.label}
            </Button>
          ))}
        </div>
      </section>
    );
  }
  // 【補足】失敗表示（赤字・role="alert"）にするのは、error か、再確認中でない query-error のとき。
  // 再試行ボタンは query-error か「認可からやり直せる error」のとき、キャンセルは query-error 以外で表示する。
  const failed =
    state.status === 'error' ||
    (state.status === 'query-error' && !state.checking);
  return (
    <section aria-label={t('subscription.title')} className={styles.content}>
      <div
        className={failed ? styles.error : ''}
        role={failed ? 'alert' : 'status'}
      >
        {state.status === 'waiting'
          ? t('subscription.waiting')
          : state.status === 'query-error' && state.checking
            ? t('subscription.checking')
            : state.message}
      </div>
      {state.status === 'waiting' && state.authorizationUrl && (
        <div className={styles.linkGroup}>
          <p className={styles.muted}>{t('subscription.browserFallback')}</p>
          <Button
            type="button"
            variant="link"
            className={styles.link}
            aria-label={t('subscription.openAuthorization')}
            onClick={() => onOpenAuthorization(state.authorizationUrl)}
          >
            {state.authorizationUrl}
          </Button>
        </div>
      )}
      {state.status === 'waiting' && <p>{t('subscription.pending')}</p>}
      <div className={styles.actions}>
        {(state.status === 'query-error' ||
          (state.status === 'error' && state.retry === 'authorization')) && (
          <Button
            type="button"
            className={styles.action}
            onClick={onRetry}
            disabled={state.status === 'query-error' && state.checking}
          >
            {t('subscription.checkAgain')}
          </Button>
        )}
        {state.status !== 'query-error' && (
          <Button
            type="button"
            variant="outline"
            className={styles.action}
            onClick={onCancel}
          >
            {t('subscription.cancel')}
          </Button>
        )}
      </div>
    </section>
  );
}
