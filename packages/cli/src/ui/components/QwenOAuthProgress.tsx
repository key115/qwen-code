/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import Link from 'ink-link';
import { theme } from '../semantic-colors.js';
import type { DeviceAuthorizationData } from '@qwen-code/qwen-code-core';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: Qwen OAuth 認証（デバイス認可フロー: Device Authorization Grant）の
// 進行状況画面。認可 URL・残り時間のカウントダウン・待機アニメーションと、タイムアウト/エラー画面を出す。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx（pendingAuthType が QWEN_OAUTH のとき）。
// 認可の完了待ち（トークンのポーリング）は packages/core/src/qwen/qwenOAuth2.ts が行い、その進捗を
// packages/cli/src/ui/hooks/useQwenAuth.ts が state に写したものが authStatus / deviceAuth として渡される。
// このコンポーネントは表示・キー操作・残り時間の計測だけを担当する。

// 【補足】authStatus は文字列リテラルのユニオン型。'idle' / 'polling' / 'success' / 'rate_limit' は
// このコンポーネント内で専用の分岐を持たず、通常の待機画面として表示される。
interface QwenOAuthProgressProps {
  onTimeout: () => void;
  onCancel: () => void;
  deviceAuth?: DeviceAuthorizationData;
  authStatus?:
    | 'idle'
    | 'polling'
    | 'success'
    | 'error'
    | 'timeout'
    | 'rate_limit';
  authMessage?: string | null;
}

// 【補足】秒数を「分:秒（2 桁ゼロ埋め）」形式にする。例: 125 → "2:05"。
function formatTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
}

export function QwenOAuthProgress({
  onTimeout,
  onCancel,
  deviceAuth,
  authStatus,
  authMessage,
}: QwenOAuthProgressProps): React.JSX.Element {
  const defaultTimeout = deviceAuth?.expires_in || 300; // Default 5 minutes （既定は 5 分）
  // 【補足】useState の初期値は最初の描画時にだけ使われる。そのため deviceAuth が後から届いても
  // timeRemaining は再初期化されず、初回描画時点の値（多くは既定の 300 秒）からカウントダウンが続く。
  const [timeRemaining, setTimeRemaining] = useState<number>(defaultTimeout);
  const [dots, setDots] = useState<string>('...');

  // 【補足】タイムアウト/エラー画面ではどのキーでも onCancel（認証方式の選択に戻る）。
  // それ以外では Esc / Ctrl+C でのみキャンセルする。
  useKeypress(
    (key) => {
      if (authStatus === 'timeout' || authStatus === 'error') {
        onCancel();
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        onCancel();
      }
    },
    { isActive: true },
  );

  // Countdown timer
  // カウントダウンタイマー
  // 【補足】1 秒ごとに残り時間を減らし、1 以下になったら onTimeout を呼んで 0 にする。
  // setTimeRemaining に関数を渡すと直前の値（prev）を受け取れるため、クロージャに古い値が
  // 閉じ込められる問題（stale closure）を避けられる。戻り値の関数はアンマウント時などに
  // タイマーを止めるクリーンアップ。onTimeout が変わるとタイマーは張り直される（残り時間の状態は維持）。
  useEffect(() => {
    const timer = setInterval(() => {
      setTimeRemaining((prev) => {
        if (prev <= 1) {
          onTimeout();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [onTimeout]);

  // Animated dots — cycle through fixed-width patterns to avoid layout shift
  // 点のアニメーション — レイアウトのずれを防ぐため、固定幅のパターンを順に切り替える
  // 【補足】依存配列が空（[]）なので、マウント時に一度だけタイマーを開始し、アンマウント時に止める。
  useEffect(() => {
    const dotFrames = ['.  ', '.. ', '...'];
    let frameIndex = 0;
    const dotsTimer = setInterval(() => {
      frameIndex = (frameIndex + 1) % dotFrames.length;
      setDots(dotFrames[frameIndex]!);
    }, 500);

    return () => clearInterval(dotsTimer);
  }, []);

  // Handle timeout state
  // タイムアウト状態の処理
  // 【補足】authMessage があればそれを、無ければ有効期限の秒数を含む定型文を表示する。
  if (authStatus === 'timeout') {
    return (
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
      >
        <Text bold color={theme.status.error}>
          {t('Qwen OAuth Authentication Timeout')}
        </Text>

        <Box marginTop={1}>
          <Text>
            {authMessage ||
              t(
                'OAuth token expired (over {{seconds}} seconds). Please select authentication method again.',
                {
                  seconds: defaultTimeout.toString(),
                },
              )}
          </Text>
        </Box>

        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('Press any key to return to authentication type selection.')}
          </Text>
        </Box>
      </Box>
    );
  }

  // 【補足】エラー状態の画面。
  if (authStatus === 'error') {
    return (
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
      >
        <Text bold color={theme.status.error}>
          {t('Qwen OAuth Authentication Error')}
        </Text>

        <Box marginTop={1}>
          <Text>
            {authMessage ||
              t('An error occurred during authentication. Please try again.')}
          </Text>
        </Box>

        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('Press any key to return to authentication type selection.')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Show loading state when no device auth is available yet
  // デバイス認可情報がまだ取得できていない間は、読み込み中の状態を表示する
  if (!deviceAuth) {
    return (
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
      >
        <Text bold>{t('Qwen OAuth Authentication')}</Text>

        <Box marginTop={1} flexDirection="column">
          <Text>{t('Waiting for Qwen OAuth authentication...')}</Text>
          <Text>
            {t('Time remaining:')} {formatTime(timeRemaining)}
          </Text>
        </Box>

        <Box marginTop={1}>
          <Text color={theme.text.secondary}>{t('Esc to cancel')}</Text>
        </Box>
      </Box>
    );
  }

  // 【補足】通常の待機画面: 認可 URL（ink-link で端末上のクリック可能なリンクにする）と、
  // 点アニメーション付きの待機表示・残り時間を出す。
  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>{t('Qwen OAuth Authentication')}</Text>

      <Box marginTop={1}>
        <Text>{t('Please visit this URL to authorize:')}</Text>
      </Box>

      <Link url={deviceAuth.verification_uri_complete || ''} fallback={false}>
        <Text color={theme.text.link} bold>
          {deviceAuth.verification_uri_complete}
        </Text>
      </Link>

      <Box marginTop={1} flexDirection="column">
        <Text>
          {t('Waiting for authorization')}
          {dots}
        </Text>
        <Text>
          {t('Time remaining:')} {formatTime(timeRemaining)}
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text color={theme.text.secondary}>{t('Esc to cancel')}</Text>
      </Box>
    </Box>
  );
}
