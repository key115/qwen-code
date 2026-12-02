/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import Link from 'ink-link';
import type { SubscriptionDeviceAuthorization } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { t } from '../../i18n/index.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import { Spinner } from './RespondingSpinner.js';

// 【補足】このファイルの役割: Qwen サブスクリプション（chat.qwen.ai アカウント）でのサインイン中に、
// デバイス認可フロー（OAuth Device Authorization Grant）の待機画面と、エラー/タイムアウト画面を表示する。
// 呼び出し元: packages/cli/src/ui/auth/SubscriptionDialog.tsx。
// deviceAuth は packages/core/src/qwen/subscription-oauth-client.ts が返すデバイス認可情報で、
// verification_uri_complete（ユーザーがブラウザで開く認可 URL）と expiresAt（有効期限、ミリ秒）を持つ。
// 認可の完了待ち（ポーリング）は呼び出し側で行い、このコンポーネントは表示とキー操作だけを担う。
// props の型はインラインで書かれており、status は 3 種類の文字列リテラルのユニオン型
// （Java の enum に近い役割を文字列で表現する TypeScript の書き方）。

export function QwenSubscriptionProgress({
  onCancel,
  deviceAuth,
  status,
  message,
}: {
  onCancel: () => void;
  deviceAuth?: SubscriptionDeviceAuthorization;
  status: 'waiting' | 'error' | 'timeout';
  message?: string;
}) {
  const authorizationUrl = deviceAuth?.verification_uri_complete;
  const waiting = status === 'waiting';
  // 【補足】キー操作:
  // - 待機中でない（エラー/タイムアウト表示中）なら、どのキーでも onCancel（認証方式の選択に戻る）。
  // - 待機中は Esc / Ctrl+C でキャンセル。
  // - 待機中に修飾キーなしの「c」が押され、認可がまだ期限内なら URL をクリップボードにコピーする。
  //   コピー失敗は無視する（`.catch(() => undefined)`。`void` は Promise を待たないことの明示）。
  //   key.paste を除外しているのは、貼り付けた文字列中の「c」で誤反応しないため【推測】。
  useKeypress(
    (key) => {
      if (!waiting || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        onCancel();
      } else if (
        key.name === 'c' &&
        !key.ctrl &&
        !key.meta &&
        !key.paste &&
        deviceAuth &&
        deviceAuth.expiresAt > Date.now() &&
        authorizationUrl
      ) {
        void copyToClipboard(authorizationUrl).catch(() => undefined);
      }
    },
    { isActive: true },
  );

  // 【補足】待機中はサインイン案内・認可 URL（ブラウザが開かなかった場合用）・スピナーを、
  // それ以外は失敗理由（message があればそれ、無ければ status に応じた定型文）を表示する。
  // <>…</> は React Fragment（余分なノードを作らずに複数要素をまとめる構文）。
  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      {waiting ? (
        <>
          <Text bold>{t('Qwen Subscription')}</Text>
          <Box marginTop={1}>
            <Text>
              {t(
                'Opening chat.qwen.ai in your browser… Sign in there to connect Qwen Code.',
              )}
            </Text>
          </Box>
          {authorizationUrl ? (
            <Box flexDirection="column">
              <Text color={theme.text.secondary}>
                {t("If the browser didn't open, visit:")}
              </Text>
              <Link url={authorizationUrl} fallback={false}>
                <Text color={theme.text.link} underline>
                  {authorizationUrl}
                </Text>
              </Link>
            </Box>
          ) : null}
          <Box marginTop={1}>
            <Text>
              <Spinner /> {t('Waiting for sign-in…')}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('c to copy link · Esc to cancel')}
            </Text>
          </Box>
        </>
      ) : (
        <>
          <Text bold color={theme.status.error}>
            {t(
              status === 'timeout'
                ? 'Qwen OAuth Authentication Timeout'
                : 'Qwen OAuth Authentication Error',
            )}
          </Text>
          <Box marginTop={1}>
            <Text>
              {message ||
                t(
                  status === 'timeout'
                    ? 'Authentication timed out. Please try again or select a different authentication method.'
                    : 'An error occurred during authentication. Please try again.',
                )}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('Press any key to return to authentication type selection.')}
            </Text>
          </Box>
        </>
      )}
    </Box>
  );
}
