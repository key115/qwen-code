/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { t } from '../../i18n/index.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';

// 【補足】このファイルの役割: Qwen サブスクリプションでのサインイン後の状態を表示する画面。
// - 'purchase-required': サインインできたが、そのプランに Qwen Code が含まれない（Plus / Pro が必要）。
//   プラン表示・再確認・プロバイダー切り替え・別アカウント利用の選択肢を出す。
// - 'error': サブスクリプション確認自体に失敗した。再接続（Retry Connection）だけを出す。
// 呼び出し元: packages/cli/src/ui/auth/SubscriptionDialog.tsx。
// 実際の確認処理やブラウザ起動は呼び出し側のコールバック（onOpenPlans 等）が担う。

// 【補足】props の型。共通の onCancel と、status の値で中身が切り替わる判別可能ユニオン型
// （discriminated union）の交差型（`&`）になっている。`props.status === 'error'` と比較すると、
// TypeScript はその分岐内で props を 'error' 側の型に自動的に絞り込む（Java の instanceof による
// キャストに近いが、文字列のタグで判定する）。
type QwenSubscriptionStatusProps = { onCancel?: () => void } & (
  | {
      status: 'purchase-required';
      email: string;
      plan: string;
      checking?: boolean;
      canCheckAgain?: boolean;
      message?: string;
      onOpenPlans: () => void;
      onCheckAgain: () => void;
      onSwitchProvider: () => void;
      onUseAnotherAccount: () => void;
    }
  | {
      status: 'error';
      message: string;
      checking?: boolean;
      onRetry: () => void;
    }
);

export function QwenSubscriptionStatus(
  props: QwenSubscriptionStatusProps,
): React.JSX.Element | null {
  // 【補足】Esc / Ctrl+C で onCancel を呼ぶ。`?.()` は onCancel が未指定なら何もしない呼び出し。
  useKeypress(
    (key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        props.onCancel?.();
      }
    },
    { isActive: true },
  );

  // 【補足】エラー時: 確認中（checking）は「確認中…」、それ以外はエラーメッセージを表示し、
  // 確認中は再接続項目を無効化（disabled）して二重実行を防ぐ。
  if (props.status === 'error') {
    return (
      <Box flexDirection="column">
        <Text color={theme.status.error}>
          {props.checking ? t('Checking your subscription…') : props.message}
        </Text>
        <DescriptiveRadioButtonSelect
          items={[
            {
              key: 'check',
              value: 'check',
              title: t('Retry Connection'),
              description: '',
              disabled: props.checking,
            },
          ]}
          onSelect={props.onRetry}
        />
      </Box>
    );
  }

  // 【補足】purchase-required 時の選択肢。項目の value に実行すべきコールバック関数そのものを入れ、
  // onSelect で `action()` として呼ぶ設計。
  // canCheckAgain が真なら「再接続」のみ、偽なら「プランを見る」「プロバイダー切り替え」を出し、
  // どちらの場合も末尾に「別アカウントを使う」を付ける。
  const actions = [
    ...(props.canCheckAgain
      ? [
          {
            key: 'check',
            value: props.onCheckAgain,
            title: t('Retry Connection'),
            description: '',
            disabled: props.checking,
          },
        ]
      : [
          {
            key: 'plans',
            value: props.onOpenPlans,
            title: t('View Plans'),
            description: t('Opens the Qwen Code plans page in your browser'),
          },
          {
            key: 'provider',
            value: props.onSwitchProvider,
            title: t('Switch Provider'),
            description: t('Choose another model provider'),
          },
        ]),
    {
      key: 'account',
      value: props.onUseAnotherAccount,
      title: t('Use another account'),
      description: '',
    },
  ];
  return (
    <Box flexDirection="column">
      <Text color={theme.status.success}>
        ✓{' '}
        {t('Signed in as {{email}} (Qwen {{plan}})', {
          email: props.email,
          plan: props.plan,
        })}
      </Text>
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
      >
        <Text bold>{t('Qwen Code is included with Qwen Plus and Pro')}</Text>
        <Box marginTop={1}>
          <Text>
            {t(
              "You're signed in with a {{plan}} account, which doesn't include Qwen Code. Choose Plus or Pro in your browser; this terminal continues automatically after you subscribe.",
              { plan: props.plan },
            )}
          </Text>
        </Box>
        <Box marginY={1}>
          <Text>
            {props.checking
              ? t('Checking your subscription…')
              : (props.message ??
                t('Waiting for your subscription to become active…'))}
          </Text>
        </Box>
        <DescriptiveRadioButtonSelect
          items={actions}
          onSelect={(action) => action()}
          itemGap={1}
        />
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('Enter to select, ↑↓ to navigate · Esc to close')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
