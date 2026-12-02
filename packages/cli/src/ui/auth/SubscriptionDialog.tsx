/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /auth で「Qwen 購読（Qwen Plus / Pro）」を選んだときのサインイン画面（Ink UI）。
// 状態遷移とロジックは ./use-subscription.ts の useSubscription() に任せ、このコンポーネントは状態に応じて
// 表示を切り替えるだけ。packages/cli/src/ui/auth/AuthDialog.tsx から描画される。
// 状態ごとの表示:
// - waiting / error / timeout: QwenSubscriptionProgress（デバイス認可の URL・コード表示や、エラー表示）
// - ready: 有効化（onConnect）処理中は「モデル読み込み中」、失敗時はエラーと Retry ボタン
// - query-error: 会員状態の照会失敗。QwenSubscriptionStatus で再試行を促す
// - purchase-required: 有料プランが無い。プラン購入ページを開く・再確認・別アカウント・別プロバイダーへの切り替え
import { Box, Text } from 'ink';
import { t } from '../../i18n/index.js';
import { QwenSubscriptionProgress } from '../components/QwenSubscriptionProgress.js';
import { QwenSubscriptionStatus } from '../components/QwenSubscriptionStatus.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { useSubscription } from './use-subscription.js';
import { RadioButtonSelect } from '../components/shared/RadioButtonSelect.js';

// 【補足】props:
// - onBack: 前の画面（認証方式の選択）へ戻る。
// - onModelSelectionRequired: 有効化時にモデル選択が必要と判明した場合の戻り先（指定時のみ）。
// - onSwitchProvider: 別のプロバイダー（API キー方式など）の設定へ移る。
// - suppressBrowserLaunch: true ならブラウザを自動で開かない（URL の表示のみ）。
// - onConnect: 有料会員確認後に呼ぶ有効化処理。useAuth.ts から activateSubscription() を呼ぶ関数が渡される。
// 型は名前付き interface ではなくインラインのオブジェクト型リテラルで宣言している。
export function SubscriptionDialog({
  onBack,
  onModelSelectionRequired,
  onSwitchProvider,
  suppressBrowserLaunch,
  onConnect,
}: {
  onBack: () => void;
  onModelSelectionRequired?: () => void;
  onSwitchProvider: () => void;
  suppressBrowserLaunch?: boolean;
  onConnect?: (signal: AbortSignal, authorizationUrl: string) => Promise<void>;
}) {
  const flow = useSubscription({
    suppressBrowserLaunch,
    onActivate: onConnect,
  });
  const { state } = flow;
  // 【補足】戻る操作。flow.cancel() で進行中のサインイン・ポーリングを中断（AbortController.abort()）してから、
  // モデル選択が必要な失敗だった場合は onModelSelectionRequired（AuthDialog.tsx では認証ダイアログを閉じる
  // closeAuthDialog）を呼び、それ以外は前画面へ戻る。
  const back = () => {
    flow.cancel();
    if (flow.modelSelectionRequired && onModelSelectionRequired)
      onModelSelectionRequired();
    else onBack();
  };
  // 【補足】ready 状態の画面だけはここで Esc / Ctrl+C を受け付ける。他の状態では子コンポーネント
  // （QwenSubscriptionProgress / QwenSubscriptionStatus）が onCancel 経由で同じ back() を呼ぶため、二重処理を避けている。
  useKeypress(
    (key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) back();
    },
    { isActive: state.status === 'ready' },
  );
  if (
    state.status === 'waiting' ||
    state.status === 'error' ||
    state.status === 'timeout'
  ) {
    return (
      <QwenSubscriptionProgress
        status={state.status}
        message={state.status === 'waiting' ? undefined : state.message}
        deviceAuth={flow.deviceAuth}
        onCancel={back}
      />
    );
  }
  // 【補足】connectionError は undefined（未発生）と文字列（発生済み、空文字もあり得る）を区別している。
  // `!== undefined` のときはエラー画面（空文字ならメッセージ行は出さず Retry のみ）、それ以外は読み込み中表示。
  // ready に到達すると use-subscription.ts の useEffect が自動で connect()（= onConnect）を 1 回呼ぶ。
  if (state.status === 'ready') {
    return flow.connectionError !== undefined ? (
      <Box flexDirection="column" marginY={1}>
        {flow.connectionError && (
          <Text color={theme.status.error}>{flow.connectionError}</Text>
        )}
        {flow.modelSelectionRequired ? (
          <Text>{t('Esc to go back')}</Text>
        ) : (
          <RadioButtonSelect
            items={[
              {
                key: 'retry',
                value: 'retry',
                label: t('Retry'),
                disabled: flow.connecting,
              },
            ]}
            onSelect={() => void flow.connect()}
            showNumbers={false}
          />
        )}
      </Box>
    ) : (
      <Box marginY={1}>
        <Text color={theme.text.secondary}>
          {t('Loading models from provider…')}
        </Text>
      </Box>
    );
  }
  if (state.status === 'query-error') {
    return (
      <QwenSubscriptionStatus
        status="error"
        message={state.message}
        checking={flow.checking}
        onRetry={flow.checkAgain}
        onCancel={back}
      />
    );
  }
  // 【補足】ここまでで処理されていない状態は 'purchase-required' のみのはずだが、TypeScript の型の絞り込み
  // （narrowing）のために明示的に判定している。以降 state.plan に型安全にアクセスできる。
  if (state.status !== 'purchase-required') return null;
  return (
    <QwenSubscriptionStatus
      status="purchase-required"
      email={flow.email}
      plan={state.plan}
      message={state.message}
      checking={flow.checking}
      canCheckAgain={flow.canCheckAgain}
      onOpenPlans={flow.openPlans}
      onCheckAgain={flow.checkAgain}
      onUseAnotherAccount={() => void flow.switchAccount()}
      onSwitchProvider={() => {
        flow.cancel();
        onSwitchProvider();
      }}
      onCancel={back}
    />
  );
}
