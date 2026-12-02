import { useState } from 'react';
import { Button } from '../ui/button';
import { useI18n } from '../../i18n';
import styles from './QwenSubscriptionStatus.module.css';
import authStyles from './AuthMessage.module.css';

// 【補足】このファイルの役割: Qwen サブスクリプションのログイン状態を表示するダイアログ版コンポーネントと、
// その状態型（QwenSubscriptionState）の定義。
// - 状態は ./use-subscription.ts の useSubscription() が管理し、./QwenSubscriptionPanel.tsx の
//   QwenSubscriptionView が dialog=true のときにこのコンポーネントで描画する。
// - サイドバー版 ./QwenSubscriptionSidebarStatus.tsx も ready 状態の表示にこれを再利用する。
// - 操作（認可ページを開く・購入ページを開く・再試行など）はすべて props のコールバックで親に委ねる。

// 【補足】サブスクリプションの状態を表す判別可能なユニオン型（discriminated union）。
// status フィールドの値で、どのプロパティを持つかが決まる（Java の sealed interface + record に近い）。
// - waiting: ブラウザでの認可待ち。authorizationUrl は手動で開くための予備リンク
// - purchase-required: ログイン済みだが有効な Plus/Pro 契約が無い。checking は再確認中、
//   canCheckAgain は「購入後の再確認」ボタンを出すか、message は補足/エラーメッセージ
// - ready: 利用可能。model は有効化で選ばれたモデル、showCommonCommands はよく使うコマンドの案内を出すか
// - query-error: 契約状態の照会に失敗（再確認できる）
// - error: 認可などの失敗。retry='authorization' なら認可からやり直せる
export type QwenSubscriptionState =
  | { status: 'waiting'; authorizationUrl: string }
  | {
      status: 'purchase-required';
      email: string;
      plan: string;
      checking?: boolean;
      canCheckAgain?: boolean;
      message?: string;
    }
  | {
      status: 'ready';
      email: string;
      plan: string;
      model?: string;
      authorizationUrl?: string;
      showCommonCommands?: boolean;
    }
  | { status: 'query-error'; message: string; checking?: boolean }
  | { status: 'error'; message: string; retry?: 'authorization' };

export interface QwenSubscriptionStatusProps {
  state: QwenSubscriptionState;
  onOpenAuthorization: (url: string) => void;
  onOpenPurchase: () => void;
  onRetry: () => void;
  onSwitchProvider: () => void;
  onUseAnotherAccount: () => void;
  onCancel: () => void;
}

export function QwenSubscriptionStatus({
  state,
  onOpenAuthorization,
  onOpenPurchase,
  onRetry,
  onSwitchProvider,
  onUseAnotherAccount,
  onCancel,
}: QwenSubscriptionStatusProps) {
  const { t, language } = useI18n();
  // 【補足】purchase-required 画面で強調表示している操作の key（フォーカス/マウスオーバーで更新）。
  const [selectedAction, setSelectedAction] = useState('plans');
  // 【補足】ready: サインイン済み・プラン有効・使用モデルを ✓ 付きで表示する。
  // data-subscription-success はモデルまで決まった（有効化完了）ことを示す目印属性。
  // `state.authorizationUrl!` の `!` は非 null アサーション（直前の && で存在確認済みだが、
  // コールバック内では型の絞り込みが引き継がれないため明示している）。
  if (state.status === 'ready') {
    return (
      <div
        role="status"
        data-subscription-success={state.model ? '' : undefined}
        className={`${styles.message} ${styles.success}`}
      >
        <p>✓ {t('subscription.signedIn', { email: state.email })}</p>
        <p>✓ {t('subscription.ready', { plan: state.plan })}</p>
        {state.model && (
          <p className={styles.muted}>
            {t('subscription.modelSummary', { model: state.model })}
          </p>
        )}
        {state.authorizationUrl && (
          <div className={styles.linkGroup}>
            <p className={styles.muted}>{t('subscription.browserFallback')}</p>
            <Button
              type="button"
              variant="link"
              className={styles.link}
              onClick={() => onOpenAuthorization(state.authorizationUrl!)}
            >
              {state.authorizationUrl}
            </Button>
          </div>
        )}
        {state.showCommonCommands && (
          <p className={styles.muted}>{t('subscription.commonCommands')}</p>
        )}
      </div>
    );
  }
  if (state.status === 'purchase-required') {
    const actions = state.canCheckAgain
      ? [
          {
            key: 'check',
            label: t('subscription.checkAgain'),
            description: '',
            onClick: onRetry,
            disabled: state.checking,
          },
        ]
      : [
          {
            key: 'plans',
            label: t('subscription.openPlans'),
            description: t('subscription.openPlansDescription'),
            onClick: onOpenPurchase,
            disabled: false,
          },
          {
            key: 'provider',
            label: t('subscription.switchProvider'),
            description: t('subscription.switchProviderDescription'),
            onClick: onSwitchProvider,
            disabled: false,
          },
        ];
    actions.push({
      key: 'account',
      label: t('subscription.useAnotherAccount'),
      description: '',
      onClick: onUseAnotherAccount,
      disabled: false,
    });
    // 【補足】選択中の操作が現在のボタン一覧に無ければ（canCheckAgain で一覧が変わった等）先頭を強調する。
    const activeAction = actions.some((action) => action.key === selectedAction)
      ? selectedAction
      : actions[0].key;
    // 【補足】ボタン群の onKeyDown で ↑/↓ キーによるフォーカス移動を実装している。
    // 無効化されていないボタンを集め、現在位置から ±1 を剰余（%）で計算して端から端へ循環させる
    // （↑ は length - 1 を足すことで負の値を避けている）。
    return (
      <section
        aria-label={t('subscription.title')}
        lang={language}
        className={styles.content}
      >
        <div role="status" className={styles.message}>
          <p className={styles.title}>{t('subscription.included')}</p>
          <p>{t('subscription.purchase-required', { plan: state.plan })}</p>
          <p
            role={state.message && !state.checking ? 'alert' : undefined}
            className={
              state.message && !state.checking ? styles.error : styles.muted
            }
          >
            {!state.message && <span aria-hidden="true">⠂ </span>}
            {state.checking
              ? t('subscription.checking')
              : (state.message ?? t('subscription.waitingForPurchase'))}
          </p>
        </div>
        <div
          className={authStyles.options}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const buttons = [
              ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                'button:not(:disabled)',
              ),
            ];
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            buttons[
              (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) %
                buttons.length
            ]?.focus();
          }}
        >
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              aria-label={action.label}
              data-selected={activeAction === action.key}
              className={`${authStyles.option} ${activeAction === action.key ? authStyles.optionActive : ''} ${styles.desktopOption}`}
              onFocus={() => setSelectedAction(action.key)}
              onMouseEnter={() => setSelectedAction(action.key)}
              onClick={action.onClick}
              disabled={action.disabled}
            >
              <span className={authStyles.optionText}>
                <span className={authStyles.label}>{action.label}</span>
                {action.description && (
                  <span className={authStyles.description}>
                    {action.description}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      </section>
    );
  }
  // 【補足】残りの状態（waiting / query-error / error）の共通表示:
  // - エラー系は role="alert"（スクリーンリーダーが即座に読み上げる）、それ以外は role="status"。
  // - waiting では手動で開ける認可リンクと「承認待ち」の案内を出す。
  // - query-error か認可からやり直せる error では「再確認」ボタン、query-error 以外では「戻る」ボタンを出す。
  return (
    <section aria-label={t('subscription.title')} className={authStyles.panel}>
      <div
        className={`${styles.message} ${
          state.status === 'error' ||
          (state.status === 'query-error' && !state.checking)
            ? authStyles.error
            : ''
        }`}
        role={
          state.status === 'error' || state.status === 'query-error'
            ? 'alert'
            : 'status'
        }
      >
        <div>
          {state.status === 'error' || state.status === 'query-error'
            ? state.status === 'query-error' && state.checking
              ? t('subscription.checking')
              : state.message
            : t('subscription.waiting')}
        </div>
      </div>
      {state.status === 'waiting' && state.authorizationUrl && (
        <div className={styles.linkGroup}>
          <p className={authStyles.muted}>
            {t('subscription.browserFallback')}
          </p>
          <button
            type="button"
            className={`${authStyles.link} ${styles.link}`}
            aria-label={t('subscription.openAuthorization')}
            onClick={() => onOpenAuthorization(state.authorizationUrl)}
          >
            {state.authorizationUrl}
          </button>
        </div>
      )}
      {state.status === 'waiting' && (
        <p className={authStyles.muted}>{t('subscription.pending')}</p>
      )}
      <div className={authStyles.actions}>
        {(state.status === 'query-error' ||
          (state.status === 'error' && state.retry === 'authorization')) && (
          <button
            type="button"
            className={`${authStyles.actionButton} self-start`}
            onClick={onRetry}
            disabled={state.status === 'query-error' && state.checking}
          >
            {t('subscription.checkAgain')}
          </button>
        )}
        {state.status !== 'query-error' && (
          <button
            type="button"
            className={authStyles.actionButton}
            onClick={onCancel}
          >
            {t('common.previous')}
          </button>
        )}
      </div>
    </section>
  );
}
