/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 認証処理（ブラウザでのログイン等）の完了待ち中に、スピナーと
// 「Waiting for auth...」を表示し、Esc / Ctrl+C でのキャンセルと 3 分のタイムアウトを扱う Ink コンポーネント。
// 【補足】基準コミット時点では、packages/cli/src 内にこのコンポーネントを描画する呼び出し元は見当たらない
// （Grep で <AuthInProgress の使用箇所なし）。【推測】旧来の認証フロー向けに残っているコンポーネント。
import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';

interface AuthInProgressProps {
  onTimeout: () => void;
}

// 【補足】onTimeout: タイムアウトした場合だけでなく、ユーザーが Esc / Ctrl+C でキャンセルした場合にも呼ばれる。
// 【推測】呼び出し側は「認証待ちの中止」として扱う想定。
export function AuthInProgress({
  onTimeout,
}: AuthInProgressProps): React.JSX.Element {
  const [timedOut, setTimedOut] = useState(false);

  useKeypress(
    (key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        onTimeout();
      }
    },
    { isActive: true },
  );

  // 【補足】マウント時に 180000ms（3 分）のタイマーを開始する。期限到達で timedOut を true にして
  // エラーメッセージ表示へ切り替え、onTimeout を呼ぶ。useEffect が返す関数はクリーンアップ関数で、
  // アンマウント時や onTimeout が変わったときにタイマーを解除する（解除しないとアンマウント後に発火してしまう）。
  // 依存配列に onTimeout があるため、呼び出し側が毎回新しい関数を渡すとタイマーがリセットされる点に注意。
  useEffect(() => {
    const timer = setTimeout(() => {
      setTimedOut(true);
      onTimeout();
    }, 180000);

    return () => clearTimeout(timer);
  }, [onTimeout]);

  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      {timedOut ? (
        <Text color={theme.status.error}>
          {t('Authentication timed out. Please try again.')}
        </Text>
      ) : (
        <Box>
          <Text>
            <Spinner type="dots" />{' '}
            {t('Waiting for auth... (Press ESC or CTRL+C to cancel)')}
          </Text>
        </Box>
      )}
    </Box>
  );
}
