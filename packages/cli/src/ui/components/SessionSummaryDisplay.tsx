/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { StatsDisplay } from './StatsDisplay.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: CLI 終了時（/quit など）に履歴へ表示される「セッションのまとめ」。
// StatsDisplay（トークン数・ツール呼び出し数などの統計）にお別れタイトルを付けて表示し、
// 再開可能なら `qwen --resume <sessionId>` の案内を添える。
// packages/cli/src/ui/components/HistoryItemDisplay.tsx から、quit 種別の履歴アイテムとして描画される。
// t() は i18n（国際化）の翻訳関数で、表示文言をロケールに応じて切り替える。

// 【補足】duration: セッションの経過時間を整形済み文字列で受け取る。width: 描画幅（端末列数）。
interface SessionSummaryDisplayProps {
  duration: string;
  width: number;
}

export const SessionSummaryDisplay: React.FC<SessionSummaryDisplayProps> = ({
  duration,
  width,
}) => {
  const config = useConfig();
  const { stats } = useSessionStats();

  // Only show the resume message if there were messages in the session AND
  // chat recording is enabled (otherwise there is nothing to resume).
  // セッション中にメッセージがあり、かつチャット記録（chat recording）が有効な場合だけ
  // 再開案内を表示する（記録が無効なら再開できるものが無いため）。
  // 【補足】`!!` は値を真偽値（boolean）へ変換する JavaScript の慣用句。
  // getChatRecordingService() が undefined なら false になる。
  const hasMessages = stats.promptCount > 0;
  const canResume = !!config.getChatRecordingService();

  return (
    <>
      <StatsDisplay
        title={t('Agent powering down. Goodbye!')}
        duration={duration}
        width={width}
      />
      {hasMessages && canResume && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {t('To continue this session, run')}{' '}
            <Text color={theme.text.accent}>
              qwen --resume {stats.sessionId}
            </Text>
          </Text>
        </Box>
      )}
    </>
  );
};
