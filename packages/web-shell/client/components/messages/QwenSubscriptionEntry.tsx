/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import styles from './AuthMessage.module.css';
import { useI18n } from '../../i18n';

// 【補足】このファイルの役割: 認証（/auth）ウィザードの最初の画面に出す「Qwen サブスクリプション」の
// 入口ボタン（「NEW」バッジ付き）。
// - 呼び出し元: packages/web-shell/client/components/messages/AuthMessage.tsx の groups 画面で、
//   選択肢一覧の先頭（groupIndex 0）として描画される。クリックでサブスクリプションのフローを開始する。
// - 見た目は AuthMessage.module.css の選択肢スタイルを共用し、selected のとき強調表示する。
// - data-web-shell-auth-option 属性は、AuthMessage.tsx が querySelectorAll で選択肢ボタンを集め、
//   選択位置へのフォーカス移動や矢印キー操作の対象にするための目印。
export function QwenSubscriptionEntry({
  selected,
  onClick,
  onFocus,
}: {
  selected: boolean;
  onClick: () => void;
  onFocus: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-web-shell-auth-option
      aria-label={t('subscription.entryTitle')}
      className={`${styles.option} ${selected ? styles.optionActive : ''}`}
      onClick={onClick}
      onFocus={onFocus}
    >
      <div className={styles.optionText}>
        <div className={styles.label}>
          {t('subscription.entryTitle')}{' '}
          <span className={styles.newBadge}>{t('subscription.new')}</span>
        </div>
        <div className={styles.description}>
          {t('subscription.entryDescription')}
        </div>
      </div>
    </button>
  );
}
